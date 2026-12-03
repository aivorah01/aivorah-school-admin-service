/**
 * School Admin -> Students: add an existing Aivorah student, transfers
 * between schools, and remove-from-school (aivorah-db migration 0039).
 *
 * A student belongs to at most one school (users.school_id). Every change of
 * that membership runs in one Postgres function, so it is all-or-nothing and
 * safe to retry. This module adds what the database cannot: input checks, the
 * lookup rate limit, what a lookup may reveal, and best-effort follow-ups
 * (class-teacher link, welcome emails) after a change is committed.
 */
const supabase = require('./supabase');
const { buildGradesSectionsView } = require('./academicStructure');
const { generateAdmissionNumber } = require('./studentAccounts');
const { normalizeCurriculum } = require('./curriculum');

// Exact-email lookups only; at most this many per admin per window.
const LOOKUP_LIMIT = 20;
const LOOKUP_WINDOW_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

// r****@example.com — enough to recognise, not enough to harvest.
function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '';
  return `${local[0]}${'*'.repeat(Math.max(3, Math.min(local.length - 1, 6)))}@${domain}`;
}

// Same rule the list uses: a student who has signed in is not "invited".
function studentDisplayStatus(dbStatus, mustChangePassword, lastActiveAt) {
  if (dbStatus === 'inactive') return 'inactive';
  if (dbStatus === 'archived') return 'archived';
  return mustChangePassword && !lastActiveAt ? 'invited' : 'active';
}

async function recentLookupCount(actorEmail) {
  const since = new Date(Date.now() - LOOKUP_WINDOW_MS).toISOString();
  const { count, error } = await supabase.from('school_student_events')
    .select('id', { count: 'exact', head: true })
    .eq('actor_email', actorEmail).eq('event', 'lookup').gte('created_at', since);
  if (error) throw error;
  return count || 0;
}

async function logEvent(schoolId, studentId, actorEmail, event, details = {}) {
  const { error } = await supabase.from('school_student_events')
    .insert({ school_id: schoolId, student_id: studentId || null, actor_email: actorEmail, event, details });
  if (error) console.warn(`[studentEnrollment] audit ${event}: ${error.message}`);
}

async function firstGuardian(studentId) {
  const { data: links } = await supabase.from('parent_children').select('parent_email').eq('child_id', studentId);
  const parentEmail = links?.[0]?.parent_email;
  if (!parentEmail) return null;
  const { data: p } = await supabase.from('users').select('name, email').eq('email', parentEmail).eq('role', 'parent').maybeSingle();
  return p ? { name: p.name, emailMasked: maskEmail(p.email) } : null;
}

async function wasWithdrawnBefore(studentId) {
  const { count } = await supabase.from('school_student_events')
    .select('id', { count: 'exact', head: true })
    .eq('student_id', studentId).in('event', ['removed', 'transfer_out']);
  return (count || 0) > 0;
}

/**
 * What may an admin of `schoolId` learn about this exact email?
 *   not_found          no account, or not a student (role is never revealed)
 *   already_enrolled   in this school (archived: true when archived here)
 *   enrolled_elsewhere in another school: name only, no school, no guardian
 *   eligible           no school, or withdrawn (archived/removed) elsewhere
 */
async function lookupStudent({ schoolId, email, actorEmail }) {
  const { data: u, error } = await supabase.from('users')
    .select('id, name, email, role, status, school_id, grade')
    .eq('email', email).maybeSingle();
  if (error) throw error;

  let result;
  if (!u || u.role !== 'student') {
    result = { status: 'not_found' };
  } else if (u.school_id === schoolId) {
    result = { status: 'already_enrolled', archived: u.status === 'archived', student: { id: u.id, name: u.name, email: u.email } };
  } else if (u.school_id && u.status !== 'archived') {
    const { data: open } = await supabase.from('student_transfer_requests')
      .select('id, status, to_school_id').eq('student_id', u.id).in('status', ['requested', 'pending', 'approved']).maybeSingle();
    result = {
      status: 'enrolled_elsewhere',
      student: { name: u.name, email: u.email },
      transfer: open ? { id: open.to_school_id === schoolId ? open.id : null, status: open.status, requestedByYou: open.to_school_id === schoolId } : null,
    };
  } else {
    result = {
      status: 'eligible',
      student: { name: u.name, email: u.email, grade: u.grade || null },
      guardian: await firstGuardian(u.id),
      previouslyWithdrawn: !!u.school_id || await wasWithdrawnBefore(u.id),
    };
  }
  await logEvent(schoolId, u?.role === 'student' ? u.id : null, actorEmail, 'lookup', { email, result: result.status });
  return result;
}

async function schoolInfo(schoolId) {
  const { data, error } = await supabase.from('schools').select('name, curriculum').eq('id', schoolId).maybeSingle();
  if (error) throw error;
  return { name: data?.name || 'School', curriculum: data?.curriculum || null };
}

// Placement fields shared by enroll and transfer, or { error }.
async function resolvePlacement(schoolId, body, resolveCurriculum) {
  const grade = String(body?.grade || '').trim();
  if (!grade) return { error: 'Grade is required' };
  const section = String(body?.section || '').trim() || null;
  const school = await schoolInfo(schoolId);
  const curriculum = normalizeCurriculum(body?.curriculum || '') || resolveCurriculum(school.curriculum, grade);
  let admissionNumber = String(body?.admissionNumber || '').trim() || null;
  if (!admissionNumber) {
    const { count } = await supabase.from('users').select('id', { count: 'exact', head: true }).eq('school_id', schoolId).eq('role', 'student');
    for (let n = count || 0; n < (count || 0) + 25; n++) {
      const candidate = generateAdmissionNumber(school.name, n);
      const { data: clash } = await supabase.from('users').select('id').eq('school_id', schoolId).eq('role', 'student').eq('admission_number', candidate).maybeSingle();
      if (!clash) { admissionNumber = candidate; break; }
    }
  }
  return { grade, section, curriculum, admissionNumber, school };
}

// Best effort, after the move committed: the class teacher's roster link,
// the same as bulk import does for a new student.
async function linkClassTeacher(schoolId, studentId, grade, section) {
  if (!grade || !section) return;
  try {
    const grades = await buildGradesSectionsView(schoolId);
    const teacherEmail = grades.find((g) => g.name === grade)?.sections.find((s) => s.name === section)?.classTeacherEmail;
    if (!teacherEmail) return;
    const { data: t } = await supabase.from('users').select('id').eq('email', teacherEmail).eq('role', 'teacher').eq('school_id', schoolId).maybeSingle();
    if (!t) return;
    await supabase.from('teacher_student').upsert({ teacher_id: t.id, student_id: studentId, subject: 'Homeroom' },
      { onConflict: 'teacher_id,student_id,subject', ignoreDuplicates: true });
  } catch (e) {
    console.warn(`[studentEnrollment] class-teacher link: ${e.message}`);
  }
}

// RPC result codes -> HTTP.
const CODE_HTTP = {
  not_found: [404, 'No student account was found for this email.'],
  already_enrolled: [409, 'This student is already enrolled in your school.'],
  archived_here: [409, 'This student is already in your school but archived. Restore them from the Archived list.'],
  enrolled_elsewhere: [409, 'This student is currently enrolled in another school. Request a transfer instead.'],
  eligible: [409, 'This student is not enrolled at another school. Add them directly instead.'],
  admission_taken: [409, 'This admission number is already used by another student in the school.'],
  grade_required: [400, 'Grade is required'],
  consent_required: [400, "Confirm that the student's parent or guardian asked for this transfer."],
  transfer_open: [409, 'A transfer request for this student is already open.'],
  student_moved: [409, 'This student is no longer enrolled at your school, so the request was closed.'],
  pending: [409, 'This request is still pending.'],
  rejected: [409, 'This request was rejected.'],
  cancelled: [409, 'This request was cancelled.'],
  completed: [409, 'This transfer is already complete.'],
  approved: [409, 'This transfer was already approved.'],
};

function rpcFailure(res, result) {
  const [status, error] = CODE_HTTP[result?.code] || [500, 'Something went wrong'];
  const extra = {};
  if (result?.studentId) extra.studentId = result.studentId;
  if (result?.requestId) extra.requestId = result.requestId;
  return res.status(status).json({ error, code: String(result?.code || 'error').toUpperCase(), ...extra });
}

async function callRpc(fn, args) {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw error;
  return data;
}

module.exports = {
  LOOKUP_LIMIT, LOOKUP_WINDOW_MS,
  normalizeEmail, maskEmail, studentDisplayStatus,
  recentLookupCount, lookupStudent, logEvent,
  resolvePlacement, linkClassTeacher, rpcFailure, callRpc, schoolInfo,
};
