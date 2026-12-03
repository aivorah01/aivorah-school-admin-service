/**
 * School Admin -> Students enrollment management (services/studentEnrollment.js,
 * aivorah-db 0039). Mounted before routes/students.js so /students/summary
 * and /students/transfer-requests are not taken for a student id.
 *
 *   GET  /students/summary                      stat cards
 *   POST /students/lookup-existing              { email }
 *   POST /students/enroll-existing              { email, grade, section?, curriculum?, admissionNumber? }
 *   GET  /students/transfer-requests            incoming (to approve) + outgoing (asked by us)
 *   POST /students/transfer-requests            { email, grade, ..., guardianConsent: true }
 *   POST /students/transfer-requests/:id/approve|reject|cancel
 *   POST /students/:id/remove-from-school       { reason? }
 *   GET  /students/:id/activity                 this school's events for the student
 */
const express = require('express');
const router = express.Router();
const supabase = require('../services/supabase');
const { sendB2BConversionWelcomeEmail } = require('../services/mailer');
const { buildGradesSectionsView } = require('../services/academicStructure');
const { deriveStatusMap } = require('../services/userStatus');
const { normalizeCurriculum } = require('../services/curriculum');
const E = require('../services/studentEnrollment');

// Same rule as routes/students.js: IB derives PYP/MYP/DP from the grade.
function resolveCurriculum(baseCurriculum, grade) {
  if (!baseCurriculum) return null;
  if (baseCurriculum !== 'IB') return normalizeCurriculum(baseCurriculum);
  const num = parseInt(String(grade || '').replace(/\D/g, ''), 10);
  if (!num || num <= 5) return 'IB PYP';
  return num <= 10 ? 'IB MYP' : 'IB DP';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Writes and lookups belong to one school's administrator only.
function schoolAdminOnly(req, res, next) {
  if (req.adminScope.scopeType !== 'school') return res.status(403).json({ error: 'Only a school administrator can manage enrollment' });
  next();
}

function effectiveSchoolId(req) {
  if (req.adminScope.scopeType === 'school') return req.adminScope.schoolId;
  return req.query.schoolId || null;
}

// ---------------------------------------------------------------- summary
router.get('/students/summary', async (req, res) => {
  const schoolId = effectiveSchoolId(req);
  if (!schoolId) return res.status(400).json({ error: 'schoolId required for platform admins' });
  try {
    const [{ data: rows, error }, grades, { count: incoming }] = await Promise.all([
      supabase.from('users').select('email, status, last_active_at').eq('school_id', schoolId).eq('role', 'student'),
      buildGradesSectionsView(schoolId),
      supabase.from('student_transfer_requests').select('id', { count: 'exact', head: true })
        .eq('from_school_id', schoolId).in('status', ['requested', 'pending']),
    ]);
    if (error) throw error;
    const map = await deriveStatusMap((rows || []).map((r) => r.email));
    const counts = { active: 0, invited: 0, inactive: 0, archived: 0 };
    for (const r of rows || []) counts[E.studentDisplayStatus(r.status, map.get(r.email) ?? true, r.last_active_at)] += 1;
    const liveGrades = grades.filter((g) => !g.archived);
    res.json({
      total: counts.active + counts.invited + counts.inactive, // the roster; archived are listed separately
      ...counts,
      grades: liveGrades.length,
      sections: liveGrades.reduce((n, g) => n + g.sections.filter((s) => !s.archived).length, 0),
      pendingTransferApprovals: incoming || 0,
    });
  } catch (err) {
    console.error('[GET /school-admin/students/summary] error:', err.message);
    res.status(500).json({ error: 'Failed to load student counts' });
  }
});

// ----------------------------------------------------------------- lookup
router.post('/students/lookup-existing', schoolAdminOnly, async (req, res) => {
  const email = E.normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Enter the student’s full email address.', code: 'INVALID_EMAIL' });
  try {
    if (await E.recentLookupCount(req.adminScope.email) >= E.LOOKUP_LIMIT) {
      return res.status(429).json({ error: 'Too many lookups. Please wait a few minutes and try again.', code: 'RATE_LIMITED' });
    }
    res.json(await E.lookupStudent({ schoolId: req.adminScope.schoolId, email, actorEmail: req.adminScope.email }));
  } catch (err) {
    console.error('[POST /school-admin/students/lookup-existing] error:', err.message);
    res.status(500).json({ error: 'Could not look up this student. Try again.' });
  }
});

// Welcome emails after a committed change; never fail the request.
function notifyJoined(schoolName, studentId, grade, section) {
  (async () => {
    const { data: s } = await supabase.from('users').select('name, email').eq('id', studentId).maybeSingle();
    if (!s) return;
    await sendB2BConversionWelcomeEmail({ to: s.email, name: s.name, role: 'student', schoolName, grade, section });
    const { data: links } = await supabase.from('parent_children').select('parent_email').eq('child_id', studentId);
    for (const l of links || []) {
      await sendB2BConversionWelcomeEmail({ to: l.parent_email, role: 'parent', schoolName, studentName: s.name, grade, section });
    }
  })().catch((e) => console.warn(`[studentEnrollment] welcome email: ${e.message}`));
}

// ----------------------------------------------------------------- enroll
router.post('/students/enroll-existing', schoolAdminOnly, async (req, res) => {
  const schoolId = req.adminScope.schoolId;
  const email = E.normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Enter the student’s full email address.', code: 'INVALID_EMAIL' });
  try {
    const p = await E.resolvePlacement(schoolId, req.body, resolveCurriculum);
    if (p.error) return res.status(400).json({ error: p.error, code: 'GRADE_REQUIRED' });
    const result = await E.callRpc('school_enroll_existing_student', {
      p_school_id: schoolId, p_email: email, p_grade: p.grade, p_section: p.section,
      p_curriculum: p.curriculum, p_admission: p.admissionNumber, p_actor: req.adminScope.email,
    });
    if (!result?.ok) return E.rpcFailure(res, result);
    await E.linkClassTeacher(schoolId, result.studentId, p.grade, p.section);
    notifyJoined(p.school.name, result.studentId, p.grade, p.section);
    res.json({ ok: true, studentId: result.studentId, grade: p.grade, section: p.section, admissionNumber: p.admissionNumber });
  } catch (err) {
    console.error('[POST /school-admin/students/enroll-existing] error:', err.message);
    res.status(500).json({ error: 'Could not add this student. Nothing was changed — try again.' });
  }
});

// -------------------------------------------------------------- transfers
router.get('/students/transfer-requests', schoolAdminOnly, async (req, res) => {
  const schoolId = req.adminScope.schoolId;
  try {
    const cols = 'id, status, grade, section, admission_number, created_at, reviewed_at, completed_at, student_id, from_school_id, to_school_id';
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const [{ data: incoming, error: e1 }, { data: outgoing, error: e2 }] = await Promise.all([
      supabase.from('student_transfer_requests').select(cols).eq('from_school_id', schoolId).in('status', ['requested', 'pending']).order('created_at', { ascending: false }),
      supabase.from('student_transfer_requests').select(cols).eq('to_school_id', schoolId).gte('updated_at', since).order('created_at', { ascending: false }),
    ]);
    if (e1 || e2) throw e1 || e2;
    const studentIds = [...new Set([...(incoming || []), ...(outgoing || [])].map((r) => r.student_id))];
    const schoolIds = [...new Set((incoming || []).map((r) => r.to_school_id))];
    const [{ data: students }, { data: schools }] = await Promise.all([
      studentIds.length ? supabase.from('users').select('id, name, email, grade, section, admission_number').in('id', studentIds) : { data: [] },
      schoolIds.length ? supabase.from('schools').select('id, name').in('id', schoolIds) : { data: [] },
    ]);
    const sById = new Map((students || []).map((s) => [s.id, s]));
    const schoolName = new Map((schools || []).map((s) => [s.id, s.name]));
    res.json({
      // Our own student: our own record of them, and who is asking.
      incoming: (incoming || []).map((r) => {
        const s = sById.get(r.student_id) || {};
        return {
          id: r.id, status: r.status, requestedAt: r.created_at, requestingSchool: schoolName.get(r.to_school_id) || 'Another school',
          student: { id: r.student_id, name: s.name || 'Student', email: s.email || '', grade: s.grade || null, section: s.section || null, admissionNumber: s.admission_number || null },
        };
      }),
      // Asked by us: the placement we asked for; nothing about their current school.
      outgoing: (outgoing || []).map((r) => {
        const s = sById.get(r.student_id) || {};
        return {
          id: r.id, status: r.status, requestedAt: r.created_at, reviewedAt: r.reviewed_at, completedAt: r.completed_at,
          student: { id: r.status === 'completed' ? r.student_id : null, name: s.name || 'Student', email: s.email || '' },
          placement: { grade: r.grade, section: r.section, admissionNumber: r.admission_number },
        };
      }),
    });
  } catch (err) {
    console.error('[GET /school-admin/students/transfer-requests] error:', err.message);
    res.status(500).json({ error: 'Failed to load transfer requests' });
  }
});

router.post('/students/transfer-requests', schoolAdminOnly, async (req, res) => {
  const schoolId = req.adminScope.schoolId;
  const email = E.normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Enter the student’s full email address.', code: 'INVALID_EMAIL' });
  if (req.body?.guardianConsent !== true) return E.rpcFailure(res, { code: 'consent_required' });
  try {
    const p = await E.resolvePlacement(schoolId, req.body, resolveCurriculum);
    if (p.error) return res.status(400).json({ error: p.error, code: 'GRADE_REQUIRED' });
    const result = await E.callRpc('school_request_student_transfer', {
      p_to_school: schoolId, p_email: email, p_grade: p.grade, p_section: p.section, p_curriculum: p.curriculum,
      p_admission: p.admissionNumber, p_guardian_consent: true, p_actor: req.adminScope.email,
    });
    if (!result?.ok) return E.rpcFailure(res, result);
    res.status(201).json({ ok: true, requestId: result.requestId, status: 'pending' });
  } catch (err) {
    console.error('[POST /school-admin/students/transfer-requests] error:', err.message);
    res.status(500).json({ error: 'Could not send the transfer request. Try again.' });
  }
});

async function review(req, res, decision) {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Request not found', code: 'NOT_FOUND' });
  try {
    const result = await E.callRpc('school_review_student_transfer', {
      p_request_id: req.params.id, p_from_school: req.adminScope.schoolId, p_decision: decision,
      p_actor: req.adminScope.email, p_note: String(req.body?.note || '').slice(0, 500),
    });
    if (!result?.ok) return E.rpcFailure(res, result);
    if (decision === 'approve' && !result.alreadyDone) {
      const { data: r } = await supabase.from('student_transfer_requests').select('to_school_id, grade, section').eq('id', req.params.id).maybeSingle();
      if (r) {
        await E.linkClassTeacher(r.to_school_id, result.studentId, r.grade, r.section);
        const school = await E.schoolInfo(r.to_school_id);
        notifyJoined(school.name, result.studentId, r.grade, r.section);
      }
    }
    res.json({ ok: true, status: result.code, alreadyDone: !!result.alreadyDone });
  } catch (err) {
    console.error(`[POST /school-admin/students/transfer-requests/:id/${decision}] error:`, err.message);
    res.status(500).json({ error: 'Nothing was changed — try again.' });
  }
}
router.post('/students/transfer-requests/:id/approve', schoolAdminOnly, (req, res) => review(req, res, 'approve'));
router.post('/students/transfer-requests/:id/reject', schoolAdminOnly, (req, res) => review(req, res, 'reject'));

router.post('/students/transfer-requests/:id/cancel', schoolAdminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Request not found', code: 'NOT_FOUND' });
  try {
    const result = await E.callRpc('school_cancel_student_transfer', {
      p_request_id: req.params.id, p_to_school: req.adminScope.schoolId, p_actor: req.adminScope.email,
    });
    if (!result?.ok) return E.rpcFailure(res, result);
    res.json({ ok: true, status: 'cancelled' });
  } catch (err) {
    console.error('[POST /school-admin/students/transfer-requests/:id/cancel] error:', err.message);
    res.status(500).json({ error: 'Nothing was changed — try again.' });
  }
});

// ----------------------------------------------------- remove from school
router.post('/students/:id/remove-from-school', schoolAdminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Student not found', code: 'NOT_FOUND' });
  try {
    const result = await E.callRpc('school_remove_student', {
      p_school_id: req.adminScope.schoolId, p_student_id: req.params.id,
      p_actor: req.adminScope.email, p_reason: String(req.body?.reason || '').slice(0, 500) || null,
    });
    if (!result?.ok) return res.status(404).json({ error: 'Student not found in your school', code: 'NOT_FOUND' });
    res.json({ ok: true, guardiansRevoked: result.guardiansRevoked || 0 });
  } catch (err) {
    console.error('[POST /school-admin/students/:id/remove-from-school] error:', err.message);
    res.status(500).json({ error: 'Could not remove this student. Nothing was changed — try again.' });
  }
});

// ------------------------------------------------------------ activity
const EVENT_LABEL = {
  enrolled_existing: 'Added to school (existing account)',
  transfer_requested: 'Transfer requested',
  transfer_cancelled: 'Transfer request cancelled',
  transfer_rejected: 'Transfer request rejected',
  transfer_completed: 'Joined by transfer',
  transfer_out: 'Left by transfer',
  removed: 'Removed from school',
};
router.get('/students/:id/activity', async (req, res) => {
  const schoolId = effectiveSchoolId(req);
  if (!schoolId) return res.status(400).json({ error: 'schoolId required for platform admins' });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Student not found' });
  try {
    // Only this school's own events, and only for a student it has (had) on its roster.
    const { data: u } = await supabase.from('users').select('id, school_id, created_at').eq('id', req.params.id).eq('role', 'student').maybeSingle();
    const { data: rows, error } = await supabase.from('school_student_events')
      .select('event, details, actor_email, created_at')
      .eq('school_id', schoolId).eq('student_id', req.params.id).neq('event', 'lookup')
      .order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    if (!u || (u.school_id !== schoolId && !(rows || []).length)) return res.status(404).json({ error: 'Student not found' });
    const joined = (rows || []).find((r) => r.event === 'enrolled_existing' || r.event === 'transfer_completed');
    // Name the actor only when they are staff of this school (never another school's admin).
    const actors = [...new Set((rows || []).map((r) => r.actor_email))];
    const { data: staff } = actors.length
      ? await supabase.from('users').select('email').in('email', actors).eq('school_id', schoolId)
      : { data: [] };
    const ours = new Set((staff || []).map((s) => s.email));
    res.json({
      enrolledOn: u.school_id === schoolId ? (joined?.created_at || u.created_at) : null,
      items: (rows || []).map((r) => ({
        event: r.event, label: EVENT_LABEL[r.event] || r.event, at: r.created_at, by: ours.has(r.actor_email) ? r.actor_email : null,
        details: { grade: r.details?.grade || null, section: r.details?.section || null, reason: r.details?.reason || null },
      })),
    });
  } catch (err) {
    console.error('[GET /school-admin/students/:id/activity] error:', err.message);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

module.exports = router;
