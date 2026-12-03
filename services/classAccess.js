/**
 * Homeroom-teacher / reader authorization for content scoped by
 * grade+section (e.g. the class timetable), ported from
 * ai-mentor/server/services/classAccess.js. Parallel to services/adminScope.js
 * but for the classTeacherEmail assignment stored on
 * schools.academic_structure (see services/academicStructure.js), not the
 * school_admin/global admin role hierarchy.
 */
const supabase = require('./supabase');
const { buildGradesSectionsView } = require('./academicStructure');

// Returns { ok: true } or { ok: false, statusCode, error }.
async function requireHomeroomTeacher(email, schoolId, grade, section) {
  const normalizedEmail = String(email || '').toLowerCase().trim();
  if (!normalizedEmail) return { ok: false, statusCode: 401, error: 'email required' };
  if (!schoolId || !grade) return { ok: false, statusCode: 400, error: 'schoolId and grade required' };

  const grades = await buildGradesSectionsView(schoolId);
  const gradeEntry = grades.find((g) => String(g.name).trim() === String(grade).trim());
  const sectionEntry = gradeEntry?.sections.find((s) => String(s.name).trim() === String(section || '').trim());
  const classTeacherEmail = String(sectionEntry?.classTeacherEmail || '').toLowerCase().trim();

  if (!classTeacherEmail || classTeacherEmail !== normalizedEmail) {
    return { ok: false, statusCode: 403, error: 'Only this class\'s homeroom teacher can do that' };
  }
  return { ok: true };
}

// Resolves { id, role, school_id, email, grade, section, curriculum } for a
// client-supplied email — identity is always re-looked-up server-side.
async function getUserContext(email) {
  if (!email) return null;
  const { data, error } = await supabase
    .from('users')
    .select('id, role, school_id, email, grade, section, curriculum, status')
    .eq('email', String(email).toLowerCase().trim())
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Can this reader (student/parent) see content for grade+section at this
// school? Students match their own grade+section; parents match any linked
// child's grade+section (via parent_children, keyed by parent_email).
async function canViewClass(userCtx, schoolId, grade, section) {
  if (!userCtx || userCtx.school_id !== schoolId) return false;
  if (userCtx.role === 'student') {
    return String(userCtx.grade || '').trim() === String(grade).trim()
      && String(userCtx.section || '').trim() === String(section || '').trim();
  }
  if (userCtx.role === 'parent') {
    const { data: kids } = await supabase
      .from('parent_children')
      .select('users!parent_children_child_id_fkey(grade, section)')
      .eq('parent_email', userCtx.email);
    return (kids || []).some((k) =>
      String(k.users?.grade || '').trim() === String(grade).trim()
      && String(k.users?.section || '').trim() === String(section || '').trim()
    );
  }
  if (userCtx.role === 'teacher' || userCtx.role === 'school_admin') return true; // homeroom teacher or admin, school already matched
  return false;
}

/**
 * A teacher's role in one class, from the database on every call (so removed
 * access ends on the next request):
 *   home      Home Class teacher (academic_structure classTeacherEmail)
 *   subjects  subjects they teach there: active Teaching Class assignments
 *             (teacher_class_assignments, aivorah-db 0041) plus, for timetables
 *             made before assignments existed, published timetable periods.
 * Archived grades/sections give no access.
 */
async function teacherClassRole(user, grade, section) {
  const none = { home: false, subjects: [], allowed: false };
  if (!user || user.role !== 'teacher' || !user.school_id || !String(grade || '').trim()) return none;
  const g = String(grade).trim();
  const s = String(section || '').trim();
  const grades = await buildGradesSectionsView(user.school_id);
  const gradeEntry = grades.find((x) => String(x.name).trim() === g);
  const sectionEntry = gradeEntry?.sections.find((x) => String(x.name).trim() === s);
  if (!gradeEntry || gradeEntry.archived || (sectionEntry && sectionEntry.archived) || (!sectionEntry && s)) return none;
  const home = !!sectionEntry && String(sectionEntry.classTeacherEmail || '').toLowerCase().trim() === String(user.email || '').toLowerCase().trim();

  const subjects = new Map();
  const { data: assigned, error } = await supabase.from('teacher_class_assignments').select('grade, section, subject')
    .eq('school_id', user.school_id).eq('teacher_id', user.id).eq('status', 'active');
  if (error) throw error;
  for (const a of assigned || []) {
    if (String(a.grade).trim().toLowerCase() === g.toLowerCase() && String(a.section || '').trim().toLowerCase() === s.toLowerCase()) {
      subjects.set(String(a.subject).trim().toLowerCase(), String(a.subject).trim());
    }
  }
  const { data: tt, error: ttErr } = await supabase.from('class_timetables').select('id')
    .eq('school_id', user.school_id).eq('grade', g).eq('section', s).maybeSingle();
  if (ttErr) throw ttErr;
  if (tt) {
    const { data: slots, error: slotErr } = await supabase.from('timetable_slots').select('subject_name')
      .eq('timetable_id', tt.id).eq('teacher_id', user.id);
    if (slotErr) throw slotErr;
    for (const sl of slots || []) {
      const name = String(sl.subject_name || '').trim();
      if (name && !subjects.has(name.toLowerCase())) subjects.set(name.toLowerCase(), name);
    }
  }
  const list = [...subjects.values()].sort((a, b) => a.localeCompare(b));
  return { home, subjects: list, allowed: home || list.length > 0 };
}

module.exports = { requireHomeroomTeacher, getUserContext, canViewClass, teacherClassRole };
