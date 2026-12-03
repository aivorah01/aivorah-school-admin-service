/**
 * Teaching Classes: data access for teacher_class_assignments (aivorah-db 0041)
 * and the timetable status of each assignment, read from the published /
 * scheduled / draft class timetables (timetable_versions, aivorah-db 0040).
 *
 * An assignment is "teacher X teaches subject S in grade G section C". It does
 * not depend on timetable periods; the status only reports whether periods exist.
 */
const supabase = require('./supabase');

const norm = (v) => String(v || '').trim();
const key = (v) => norm(v).toLowerCase();
const sameClass = (a, grade, section) => key(a.grade) === key(grade) && key(a.section) === key(section);
const classLabel = (grade, section) => `${norm(grade)}${norm(section) ? ` ${norm(section)}` : ''}`;
const COLS = 'id, school_id, teacher_id, grade, section, subject, curriculum, academic_year, status, source, revision, created_by, created_at, updated_by, updated_at';

const raise = (error) => { if (error) throw new Error(error.message || String(error)); };

async function activeForTeacher(schoolId, teacherId) {
  const { data, error } = await supabase.from('teacher_class_assignments').select(COLS)
    .eq('school_id', schoolId).eq('teacher_id', teacherId).eq('status', 'active');
  raise(error);
  return data || [];
}

async function activeForSchool(schoolId) {
  const { data, error } = await supabase.from('teacher_class_assignments').select(COLS)
    .eq('school_id', schoolId).eq('status', 'active');
  raise(error);
  return data || [];
}

async function getOne(schoolId, id) {
  const { data, error } = await supabase.from('teacher_class_assignments').select(COLS)
    .eq('school_id', schoolId).eq('id', id).maybeSingle();
  raise(error);
  return data || null;
}

// Class timetable versions that matter for status: live, scheduled, open drafts.
async function classVersions(schoolId) {
  const { data, error } = await supabase.from('timetable_versions')
    .select('id, grade, section, status, entries, period_defs, effective_from, published_at, version_no')
    .eq('school_id', schoolId).eq('kind', 'class').in('status', ['published', 'scheduled', 'draft']);
  raise(error);
  const byClass = new Map();
  for (const v of data || []) {
    const k = `${key(v.grade)}|${key(v.section)}`;
    const cur = byClass.get(k) || { live: null, scheduled: [], draft: null };
    if (v.status === 'draft') cur.draft = v;
    else if (v.status === 'scheduled') cur.scheduled.push(v);
    else if (!cur.live || String(v.published_at || '') > String(cur.live.published_at || '')) cur.live = v;
    byClass.set(k, cur);
  }
  return byClass;
}

// The lessons of one teacher + subject in one version of a class timetable.
function periodsIn(version, teacherId, subject) {
  if (!version) return [];
  const defs = Array.isArray(version.period_defs) ? version.period_defs : [];
  return (Array.isArray(version.entries) ? version.entries : [])
    .filter((e) => e && e.teacherId === teacherId && e.type !== 'free' && (!subject || key(e.subject) === key(subject)))
    .map((e) => {
      const p = defs.find((d) => d && (d.id === e.periodId || d.code === e.periodCode)) || {};
      return { day: e.day, periodCode: e.periodCode, start: p.start || '', end: p.end || '', subject: e.subject, room: e.room || '' };
    });
}

/** { status: 'scheduled'|'upcoming'|'draft'|'none', periodsPerWeek, upcomingFrom, draftPeriods } */
function timetableStatus(versionsByClass, a) {
  const v = versionsByClass.get(`${key(a.grade)}|${key(a.section)}`) || { live: null, scheduled: [], draft: null };
  const live = periodsIn(v.live, a.teacher_id, a.subject);
  const next = v.scheduled.slice().sort((x, y) => String(x.effective_from).localeCompare(String(y.effective_from)))[0] || null;
  const upcoming = next ? periodsIn(next, a.teacher_id, a.subject) : [];
  const draft = periodsIn(v.draft, a.teacher_id, a.subject);
  let status = 'none';
  if (live.length) status = 'scheduled';
  else if (upcoming.length) status = 'upcoming';
  else if (draft.length) status = 'draft';
  return {
    status,
    periodsPerWeek: live.length,
    periods: live,
    upcomingFrom: upcoming.length ? String(next.effective_from).slice(0, 10) : null,
    upcomingPeriods: upcoming.length,
    draftPeriods: draft.length,
  };
}

function out(a, versionsByClass) {
  return {
    id: a.id, teacherId: a.teacher_id, grade: a.grade, section: a.section, label: classLabel(a.grade, a.section),
    subject: a.subject, curriculum: a.curriculum, academicYear: a.academic_year, source: a.source, revision: a.revision,
    createdAt: a.created_at, createdBy: a.created_by, updatedAt: a.updated_at, updatedBy: a.updated_by,
    timetable: versionsByClass ? timetableStatus(versionsByClass, a) : null,
  };
}

// teacher_student links for a newly assigned subject (the dashboard's student lists use them).
async function linkStudents(schoolId, teacherId, grade, section, subjects) {
  let q = supabase.from('users').select('id, status').eq('school_id', schoolId).eq('role', 'student').eq('grade', grade);
  q = section ? q.eq('section', section) : q;
  const { data: students } = await q;
  const rows = [];
  for (const s of (students || []).filter((x) => x.status !== 'archived')) {
    for (const subject of subjects) rows.push({ teacher_id: teacherId, student_id: s.id, subject });
  }
  if (!rows.length) return 0;
  const { error } = await supabase.from('teacher_student').upsert(rows, { onConflict: 'teacher_id,student_id,subject', ignoreDuplicates: true });
  if (error) console.warn('[teacherAssignments] linking students failed:', error.message);
  return rows.length;
}

async function unlinkStudents(schoolId, teacherId, grade, section, subject) {
  let q = supabase.from('users').select('id').eq('school_id', schoolId).eq('role', 'student').eq('grade', grade);
  q = section ? q.eq('section', section) : q;
  const { data: students } = await q;
  const ids = (students || []).map((s) => s.id);
  if (!ids.length) return;
  const { error } = await supabase.from('teacher_student').delete().eq('teacher_id', teacherId).eq('subject', subject).in('student_id', ids);
  if (error) console.warn('[teacherAssignments] unlinking students failed:', error.message);
}

module.exports = {
  norm, key, sameClass, classLabel, activeForTeacher, activeForSchool, getOne, classVersions, periodsIn, timetableStatus, out,
  linkStudents, unlinkStudents,
};
