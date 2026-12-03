/**
 * Subjects a class may be assigned, per curriculum / programme. Moved from the
 * frontend (src/screens/school-admin/teachers/utils/teachingEntries.ts) so the
 * server, not the browser, decides which class + subject combinations are
 * valid. A school can also use any subject already on its timetables.
 */
const { normalizeCurriculum } = require('./curriculum');

const norm = (v) => String(v || '').trim();
const gradeNum = (grade) => {
  const m = norm(grade).match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
};

// A school's base curriculum (IB / CBSE / ...) -> the programme of one grade.
function curriculumForGrade(baseCurriculum, grade) {
  const base = normalizeCurriculum(baseCurriculum || '') || null;
  if (!base) return null;
  if (base !== 'IB') return base;
  const named = norm(grade).toUpperCase().match(/\b(PYP|MYP|DP)\b/);
  if (named) return `IB ${named[1]}`;
  const n = gradeNum(grade);
  if (!n || n <= 5) return 'IB PYP';
  return n <= 10 ? 'IB MYP' : 'IB DP';
}

function subjectsForCurriculum(curriculum, grade) {
  if (curriculum === 'IB PYP') return ['English', 'Mathematics', 'Science', 'Social Studies', 'Arts', 'Physical Education', 'PSPE'];
  if (curriculum === 'IB MYP') return ['Language & Literature', 'Language Acquisition', 'Individuals & Societies', 'Sciences', 'Mathematics', 'Arts', 'Physical & Health Education', 'Design'];
  if (curriculum === 'IB DP') return ['Language & Literature', 'Language Acquisition', 'Individuals & Societies', 'Sciences', 'Mathematics', 'The Arts', 'Theory of Knowledge'];
  if (curriculum === 'Cambridge') return ['English', 'Mathematics', 'Science', 'Global Perspectives', 'ICT', 'Art & Design'];
  if (curriculum === 'CBSE' || curriculum === 'ICSE') {
    const n = gradeNum(grade);
    if (!grade || n <= 5) return ['English', 'Mathematics', 'EVS', 'Hindi', 'Art', 'Physical Education'];
    if (n >= 11) {
      return ['English', 'Physics', 'Chemistry', 'Mathematics', 'Biology', 'Computer Science', 'Accountancy', 'Business Studies',
        'Economics', 'History', 'Political Science', 'Geography', 'Psychology', 'Sociology', 'Physical Education'];
    }
    return ['English', 'Mathematics', 'Science', 'Social Science', 'Hindi', 'ICT', 'Art', 'Physical Education'];
  }
  return ['English', 'Mathematics', 'Science', 'Social Studies'];
}

/** Allowed subjects for one class: the curriculum list plus the school's timetable subjects for that class. */
function allowedSubjects(baseCurriculum, grade, timetableSubjects = []) {
  const curriculum = curriculumForGrade(baseCurriculum, grade);
  const seen = new Map();
  for (const s of [...subjectsForCurriculum(curriculum, grade), ...timetableSubjects]) {
    const k = norm(s).toLowerCase();
    if (k && !seen.has(k)) seen.set(k, norm(s));
  }
  return { curriculum, subjects: [...seen.values()] };
}

module.exports = { curriculumForGrade, subjectsForCurriculum, allowedSubjects };
