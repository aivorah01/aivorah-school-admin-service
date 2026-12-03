/**
 * Teaching Classes for one teacher (School Admin, own school only):
 *
 *   GET    /teachers/:id/assignments              Home Classes + Teaching Classes + timetable status + class options
 *   POST   /teachers/:id/assignments              { grade, section, subjects[] }  one row per subject
 *   PATCH  /teachers/:id/assignments/:aid         { subject?, revision }          rename a subject (no periods)
 *   GET    /teachers/:id/assignments/:aid/impact  what removing it would affect
 *   DELETE /teachers/:id/assignments/:aid?revision=  end it (only when no timetable periods use it;
 *                                                    otherwise 409 + impact: the admin reassigns or
 *                                                    unassigns the periods in Timetable first)
 *   GET    /subjects?grade=                       subjects allowed for a class
 *
 * The Home Class itself stays in Classes (academic_structure classTeacherEmail).
 */
const express = require('express');
const supabase = require('../services/supabase');
const { buildGradesSectionsView } = require('../services/academicStructure');
const { normalizeCurriculum } = require('../services/curriculum');
const { allowedSubjects } = require('../services/curriculumSubjects');
const ta = require('../services/teacherAssignments');

const router = express.Router();
const { norm, key, classLabel } = ta;

function schoolOf(req, res) {
  if (req.adminScope.scopeType !== 'school') {
    res.status(403).json({ error: 'Only a school administrator can manage teaching classes' });
    return null;
  }
  return req.adminScope.schoolId;
}

async function loadTeacher(schoolId, id) {
  const { data, error } = await supabase.from('users').select('id, name, email, status, phone, created_at, role, school_id')
    .eq('id', id).eq('school_id', schoolId).eq('role', 'teacher').maybeSingle();
  if (error) throw error;
  return data || null;
}

async function schoolInfo(schoolId) {
  const { data } = await supabase.from('schools').select('curriculum, academic_year').eq('id', schoolId).maybeSingle();
  return { curriculum: normalizeCurriculum(data?.curriculum || '') || null, academicYear: data?.academic_year || null };
}

function activeClasses(grades) {
  const out = [];
  for (const g of grades || []) {
    if (g.archived) continue;
    const secs = (g.sections || []).filter((s) => !s.archived);
    if (!secs.length) out.push({ grade: g.name, section: '', studentCount: g.totalStudents || 0, classTeacherEmail: null });
    for (const s of secs) out.push({ grade: g.name, section: s.name, studentCount: s.studentCount || 0, classTeacherEmail: s.classTeacherEmail || null });
  }
  return out.map((c) => ({ ...c, label: classLabel(c.grade, c.section) }));
}

// Distinct subjects on one class's live timetable (lets schools keep their own subject names).
function timetableSubjects(versionsByClass, grade, section) {
  const v = versionsByClass.get(`${key(grade)}|${key(section)}`);
  const entries = [...(v?.live?.entries || []), ...(v?.draft?.entries || [])];
  return [...new Set(entries.filter((e) => e && e.type === 'class' && norm(e.subject)).map((e) => norm(e.subject)))];
}

const fail = (label, res, err) => {
  console.error(`[${label}]`, err.message);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
};

router.get('/subjects', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const grade = norm(req.query.grade);
    const section = norm(req.query.section);
    const [info, versions] = await Promise.all([schoolInfo(schoolId), ta.classVersions(schoolId)]);
    res.json(allowedSubjects(info.curriculum, grade, timetableSubjects(versions, grade, section)));
  } catch (err) { fail('GET /subjects', res, err); }
});

router.get('/teachers/:id/assignments', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const teacher = await loadTeacher(schoolId, req.params.id);
    if (!teacher) return res.status(404).json({ error: 'That teacher was not found in this school' });
    const [grades, rows, versions, info, prefs] = await Promise.all([
      buildGradesSectionsView(schoolId), ta.activeForTeacher(schoolId, teacher.id), ta.classVersions(schoolId), schoolInfo(schoolId),
      supabase.from('user_preferences').select('data').eq('user_email', teacher.email).maybeSingle(),
    ]);
    const classes = activeClasses(grades);
    const homeClasses = classes.filter((c) => key(c.classTeacherEmail) === key(teacher.email)).map((c) => {
      const v = versions.get(`${key(c.grade)}|${key(c.section)}`);
      return { grade: c.grade, section: c.section, label: c.label, studentCount: c.studentCount,
        timetable: { status: v?.live ? 'published' : v?.scheduled?.length ? 'upcoming' : v?.draft ? 'draft' : 'none' } };
    });
    const archived = new Set();
    for (const g of grades) for (const s of g.sections || []) if (g.archived || s.archived) archived.add(`${key(g.name)}|${key(s.name)}`);
    const teaching = rows.map((a) => ({ ...ta.out(a, versions), archived: archived.has(`${key(a.grade)}|${key(a.section)}`) }))
      .sort((x, y) => x.label.localeCompare(y.label, undefined, { numeric: true }) || x.subject.localeCompare(y.subject));
    const teaches = Array.isArray(prefs?.data?.data?.teaches) ? prefs.data.data.teaches : [];
    res.json({
      teacher: {
        id: teacher.id, name: teacher.name, email: teacher.email, status: teacher.status, phone: teacher.phone || null, joinedAt: teacher.created_at,
        profileSubjects: [...new Set(teaches.flatMap((t) => (Array.isArray(t?.subjects) ? t.subjects : [])).map(norm).filter(Boolean))],
      },
      homeClasses,
      teaching,
      classes: classes.map((c) => ({ grade: c.grade, section: c.section, label: c.label, studentCount: c.studentCount })),
      curriculum: info.curriculum,
      academicYear: info.academicYear,
    });
  } catch (err) { fail('GET /teachers/:id/assignments', res, err); }
});

router.post('/teachers/:id/assignments', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const teacher = await loadTeacher(schoolId, req.params.id);
    if (!teacher) return res.status(404).json({ error: 'That teacher was not found in this school' });
    if (['archived', 'inactive', 'blocked'].includes(teacher.status)) return res.status(409).json({ error: `${teacher.name} is ${teacher.status}; reactivate the account before assigning classes.` });
    const grade = norm(req.body?.grade);
    const section = norm(req.body?.section);
    const subjects = [...new Map((Array.isArray(req.body?.subjects) ? req.body.subjects : []).map(norm).filter(Boolean).map((s) => [key(s), s])).values()];
    if (!grade) return res.status(400).json({ error: 'Choose a grade.' });
    if (!subjects.length) return res.status(400).json({ error: 'Choose at least one subject.' });
    if (subjects.length > 12) return res.status(400).json({ error: 'At most 12 subjects at once.' });

    const [grades, versions, info, existing] = await Promise.all([
      buildGradesSectionsView(schoolId), ta.classVersions(schoolId), schoolInfo(schoolId), ta.activeForTeacher(schoolId, teacher.id),
    ]);
    const cls = activeClasses(grades).find((c) => key(c.grade) === key(grade) && key(c.section) === key(section));
    if (!cls) return res.status(404).json({ error: `${classLabel(grade, section)} is not an active class in this school.` });
    const allowed = allowedSubjects(info.curriculum, cls.grade, timetableSubjects(versions, cls.grade, cls.section));
    const allowedByKey = new Map(allowed.subjects.map((s) => [key(s), s]));
    const invalid = subjects.filter((s) => !allowedByKey.has(key(s)));
    if (invalid.length) return res.status(400).json({ error: `${invalid.join(', ')} ${invalid.length > 1 ? 'are' : 'is'} not a subject of ${cls.label} (${allowed.curriculum || 'this curriculum'}).`, invalid, allowed: allowed.subjects });
    const dup = subjects.filter((s) => existing.some((a) => ta.sameClass(a, cls.grade, cls.section) && key(a.subject) === key(s)))
      .map((s) => allowedByKey.get(key(s)));
    if (dup.length) return res.status(409).json({ error: `${teacher.name} already teaches ${dup.join(', ')} in ${cls.label}.`, duplicate: dup });

    const now = new Date().toISOString();
    const rows = subjects.map((s) => ({
      school_id: schoolId, teacher_id: teacher.id, grade: cls.grade, section: cls.section, subject: allowedByKey.get(key(s)),
      curriculum: allowed.curriculum, academic_year: info.academicYear, source: 'admin',
      created_by: req.adminEmail, updated_by: req.adminEmail, created_at: now, updated_at: now,
    }));
    const { data, error } = await supabase.from('teacher_class_assignments').insert(rows).select('id');
    if (error) {
      if (/teacher_class_assignments_active_uniq|duplicate key/i.test(error.message || '')) {
        return res.status(409).json({ error: `${teacher.name} was just given one of these subjects in ${cls.label} by someone else. Reload to see it.`, stale: true });
      }
      throw error;
    }
    await ta.linkStudents(schoolId, teacher.id, cls.grade, cls.section, rows.map((r) => r.subject));
    res.status(201).json({ ok: true, ids: (data || []).map((d) => d.id) });
  } catch (err) { fail('POST /teachers/:id/assignments', res, err); }
});

async function impactOf(schoolId, a) {
  const versions = await ta.classVersions(schoolId);
  const status = ta.timetableStatus(versions, a);
  const others = (await ta.activeForSchool(schoolId))
    .filter((o) => o.id !== a.id && o.teacher_id !== a.teacher_id && ta.sameClass(o, a.grade, a.section) && key(o.subject) === key(a.subject));
  const { data: names } = others.length ? await supabase.from('users').select('id, name, status').in('id', others.map((o) => o.teacher_id)) : { data: [] };
  return {
    assignment: ta.out(a, versions),
    periods: status.periods,
    periodsPerWeek: status.periodsPerWeek,
    draftPeriods: status.draftPeriods,
    upcomingFrom: status.upcomingFrom,
    upcomingPeriods: status.upcomingPeriods,
    hasPeriods: status.periodsPerWeek + status.draftPeriods + status.upcomingPeriods > 0,
    eligibleTeachers: (names || []).filter((u) => !['archived', 'inactive', 'blocked'].includes(u.status)).map((u) => ({ id: u.id, name: u.name })),
    accessLost: [
      `${a.subject} marks and reports in ${classLabel(a.grade, a.section)}`,
      `${a.subject} student progress in ${classLabel(a.grade, a.section)}`,
      `the ${classLabel(a.grade, a.section)} class page, unless they still teach another subject there or it is their Home Class`,
    ],
  };
}

router.get('/teachers/:id/assignments/:aid/impact', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const a = await ta.getOne(schoolId, req.params.aid);
    if (!a || a.teacher_id !== req.params.id || a.status !== 'active') return res.status(404).json({ error: 'This teaching class no longer exists. Reload.' });
    res.json(await impactOf(schoolId, a));
  } catch (err) { fail('GET impact', res, err); }
});

router.patch('/teachers/:id/assignments/:aid', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const a = await ta.getOne(schoolId, req.params.aid);
    if (!a || a.teacher_id !== req.params.id || a.status !== 'active') return res.status(404).json({ error: 'This teaching class no longer exists. Reload.' });
    const revision = Number(req.body?.revision);
    if (!Number.isInteger(revision)) return res.status(400).json({ error: 'revision is required' });
    const subject = norm(req.body?.subject);
    if (!subject) return res.status(400).json({ error: 'Choose a subject.' });
    if (key(subject) === key(a.subject)) return res.json({ ok: true, unchanged: true });
    const impact = await impactOf(schoolId, a);
    if (impact.hasPeriods) {
      return res.status(409).json({ error: `${a.subject} in ${classLabel(a.grade, a.section)} has timetable periods. Change those periods in Timetable first, then change the subject.`, impact });
    }
    const [info, versions, existing] = await Promise.all([schoolInfo(schoolId), ta.classVersions(schoolId), ta.activeForTeacher(schoolId, a.teacher_id)]);
    const allowed = allowedSubjects(info.curriculum, a.grade, timetableSubjects(versions, a.grade, a.section));
    const canonical = allowed.subjects.find((s) => key(s) === key(subject));
    if (!canonical) return res.status(400).json({ error: `${subject} is not a subject of ${classLabel(a.grade, a.section)}.`, allowed: allowed.subjects });
    if (existing.some((o) => o.id !== a.id && ta.sameClass(o, a.grade, a.section) && key(o.subject) === key(canonical))) {
      return res.status(409).json({ error: `Already assigned ${canonical} in ${classLabel(a.grade, a.section)}.` });
    }
    const { data, error } = await supabase.from('teacher_class_assignments')
      .update({ subject: canonical, revision: revision + 1, updated_by: req.adminEmail, updated_at: new Date().toISOString() })
      .eq('id', a.id).eq('school_id', schoolId).eq('status', 'active').eq('revision', revision).select('id');
    if (error) throw error;
    if (!data || !data.length) return res.status(409).json({ error: 'This teaching class was changed by someone else since you opened it. Reload to see the newest version.', stale: true });
    await ta.unlinkStudents(schoolId, a.teacher_id, a.grade, a.section, a.subject);
    await ta.linkStudents(schoolId, a.teacher_id, a.grade, a.section, [canonical]);
    res.json({ ok: true });
  } catch (err) { fail('PATCH assignment', res, err); }
});

router.delete('/teachers/:id/assignments/:aid', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const a = await ta.getOne(schoolId, req.params.aid);
    if (!a || a.teacher_id !== req.params.id || a.status !== 'active') return res.status(404).json({ error: 'This teaching class no longer exists. Reload.' });
    const revision = Number(req.query.revision);
    const impact = await impactOf(schoolId, a);
    if (impact.hasPeriods) {
      return res.status(409).json({
        error: `${a.subject} in ${classLabel(a.grade, a.section)} has ${impact.periodsPerWeek + impact.draftPeriods + impact.upcomingPeriods} timetable period(s). Reassign them or leave them without a teacher first.`,
        hasPeriods: true, impact,
      });
    }
    const { error } = await supabase.rpc('teacher_assignment_end', {
      p_school_id: schoolId, p_assignment_id: a.id, p_revision: Number.isInteger(revision) ? revision : a.revision,
      p_actor: req.adminEmail, p_reason: norm(req.query.reason) || null,
      p_version_ids: null, p_version_revisions: null, p_school_revision: null, p_today: new Date().toISOString().slice(0, 10),
    });
    if (error) {
      if (/TA_STALE|TA_NOT_ACTIVE/.test(error.message || '')) return res.status(409).json({ error: 'This teaching class was changed by someone else since you opened it. Reload.', stale: true });
      throw error;
    }
    res.json({ ok: true });
  } catch (err) { fail('DELETE assignment', res, err); }
});

// PUT /teachers/:id/profile-subjects { teaches: [{ curriculum, grade, subjects[] }] }
// The teacher's subject profile (what they can teach), kept in
// user_preferences.data.teaches as before. It grants no class access by itself:
// classes come from the Home Class and Teaching Classes.
router.put('/teachers/:id/profile-subjects', async (req, res) => {
  const schoolId = schoolOf(req, res);
  if (!schoolId) return;
  try {
    const teacher = await loadTeacher(schoolId, req.params.id);
    if (!teacher) return res.status(404).json({ error: 'That teacher was not found in this school' });
    const raw = Array.isArray(req.body?.teaches) ? req.body.teaches : null;
    if (!raw) return res.status(400).json({ error: 'teaches must be a list' });
    const teaches = raw.slice(0, 20).map((e) => ({
      curriculum: normalizeCurriculum(e?.curriculum || '') || '',
      grade: norm(e?.grade),
      subjects: [...new Set((Array.isArray(e?.subjects) ? e.subjects : []).map(norm).filter(Boolean))].slice(0, 30),
    })).filter((e) => e.curriculum && e.grade);
    const { data: pref, error: readErr } = await supabase.from('user_preferences').select('data').eq('user_email', teacher.email).maybeSingle();
    if (readErr) throw readErr;
    const data = { ...(pref?.data || {}), teaches, teachCurriculum: teaches[0]?.curriculum || null, teachGrade: teaches[0]?.grade || null };
    const { error } = await supabase.from('user_preferences').upsert({ user_email: teacher.email, data });
    if (error) throw error;
    res.json({ ok: true, teaches });
  } catch (err) { fail('PUT profile-subjects', res, err); }
});

module.exports = router;
