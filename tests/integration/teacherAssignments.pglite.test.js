// Teaching Classes + Home Class on a real Postgres (PGlite) with every
// aivorah-db migration (0001-0041): assign / rename / remove teaching classes,
// duplicate and invalid-subject checks, timetable status and removal impact,
// the Home Class change removing the previous teacher's access, and the class
// page (workspace / posts) opening for subject teachers but not for others.
//
// Run with `npm run test:db` (PGlite needs node --experimental-vm-modules under
// Jest) and the aivorah-db repo: AIVORAH_DB_DIR, or a sibling ../aivorah-db
// checkout. Skipped, with a note, otherwise.
const fs = require('fs');
const path = require('path');

const DB_DIR = process.env.AIVORAH_DB_DIR || path.join(__dirname, '..', '..', '..', 'aivorah-db');
const MIGRATIONS = path.join(DB_DIR, 'supabase', 'migrations');
const VM_MODULES = `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS || ''}`.includes('--experimental-vm-modules');
const READY = VM_MODULES && fs.existsSync(path.join(MIGRATIONS, '0041_teacher_class_assignments.sql'));

const mockDb = { client: null };
jest.mock('../../services/supabase', () => ({
  from: (...a) => mockDb.client.from(...a),
  rpc: (...a) => mockDb.client.rpc(...a),
}));
jest.mock('../../services/firebaseToken', () => ({ verifyIdToken: async (token) => ({ email: token }) }));

const request = require('supertest');
const { createPgliteSupabase } = require('../helpers/pgliteSupabase');
const app = require('../../index');

const S = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';
const PRIYA = '20000000-0000-4000-8000-000000000001';
const RAVI = '20000000-0000-4000-8000-000000000002';
const STRANGER = '20000000-0000-4000-8000-000000000003';
const KID_5B = '10000000-0000-4000-8000-000000000001';
const KID_5A = '10000000-0000-4000-8000-000000000002';
const KID_3A = '10000000-0000-4000-8000-000000000003';
const ADMIN = 'admin@alpha.test';
const as = (email) => ({ Authorization: `Bearer ${email}` });
const q = async (sql, p) => (await mockDb.client.db.query(sql, p)).rows;

const describeDb = READY ? describe : describe.skip;
if (!READY) console.warn('teacherAssignments.pglite: skipped (run `npm run test:db` with aivorah-db next to this repo or AIVORAH_DB_DIR set)');

describeDb('teaching classes on PGlite', () => {
  jest.setTimeout(60000);

  beforeAll(async () => {
    mockDb.client = await createPgliteSupabase(MIGRATIONS);
    await mockDb.client.db.exec(`
      insert into schools (id, name, curriculum, academic_year, academic_structure) values
        ('${S}', 'Alpha', 'IB', '2026-27', '{"grades":[{"name":"Grade 3","sections":[{"name":"A","classTeacherEmail":"priya@alpha.test"}]},{"name":"Grade 5","sections":[{"name":"A"},{"name":"B"}]},{"name":"Grade 7","archived":true,"sections":[{"name":"A"}]}]}'),
        ('${OTHER}', 'Beta', 'CBSE', null, null);
      insert into users (id, name, email, role, school_id, grade, section, status) values
        ('${PRIYA}', 'Priya Menon', 'priya@alpha.test', 'teacher', '${S}', null, null, 'active'),
        ('${RAVI}', 'Ravi Kumar', 'ravi@alpha.test', 'teacher', '${S}', null, null, 'active'),
        ('${STRANGER}', 'Other School', 'x@beta.test', 'teacher', '${OTHER}', null, null, 'active'),
        ('${KID_5B}', 'Kid 5B', 'k5b@alpha.test', 'student', '${S}', 'Grade 5', 'B', 'active'),
        ('${KID_5A}', 'Kid 5A', 'k5a@alpha.test', 'student', '${S}', 'Grade 5', 'A', 'active'),
        ('${KID_3A}', 'Kid 3A', 'k3a@alpha.test', 'student', '${S}', 'Grade 3', 'A', 'active');
      insert into users (name, email, role, school_id) values ('Admin', '${ADMIN}', 'school_admin', '${S}'), ('Beta Admin', 'admin@beta.test', 'school_admin', '${OTHER}');
      insert into teacher_student (teacher_id, student_id, subject) values ('${PRIYA}', '${KID_3A}', 'Homeroom');
    `);
  });

  const state = {};

  test('only school admins of the teacher\'s school', async () => {
    expect((await request(app).get(`/school-admin/teachers/${PRIYA}/assignments`).set(as('ravi@alpha.test'))).status).toBe(403);
    expect((await request(app).get(`/school-admin/teachers/${PRIYA}/assignments`).set(as('admin@beta.test'))).status).toBe(404);
    const r = await request(app).get(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN));
    expect(r.status).toBe(200);
    expect(r.body.homeClasses).toEqual([expect.objectContaining({ label: 'Grade 3 A', timetable: { status: 'none' } })]);
    expect(r.body.teaching).toEqual([]);
    expect(r.body.classes.map((c) => c.label)).toEqual(['Grade 3 A', 'Grade 5 A', 'Grade 5 B']); // archived Grade 7 left out
  });

  test('subjects come from the class curriculum', async () => {
    const r = await request(app).get('/school-admin/subjects?grade=Grade 5&section=B').set(as(ADMIN));
    expect(r.body.curriculum).toBe('IB PYP');
    expect(r.body.subjects).toEqual(expect.arrayContaining(['Mathematics', 'Science']));
  });

  test('assign several subjects in one class; duplicates, invalid subjects and unknown classes are refused', async () => {
    const ok = await request(app).post(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN)).send({ grade: 'Grade 5', section: 'B', subjects: ['mathematics', 'Science'] });
    expect(ok.status).toBe(201);
    expect(ok.body.ids).toHaveLength(2);
    const rows = await q("select subject, curriculum, academic_year, source from teacher_class_assignments where status = 'active' order by subject");
    expect(rows).toEqual([
      { subject: 'Mathematics', curriculum: 'IB PYP', academic_year: '2026-27', source: 'admin' },
      { subject: 'Science', curriculum: 'IB PYP', academic_year: '2026-27', source: 'admin' },
    ]);
    // Links only to students of 5 B, never 5 A.
    const links = await q(`select student_id, subject from teacher_student where teacher_id = '${PRIYA}' and subject <> 'Homeroom' order by subject`);
    expect(links).toEqual([{ student_id: KID_5B, subject: 'Mathematics' }, { student_id: KID_5B, subject: 'Science' }]);

    const dup = await request(app).post(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN)).send({ grade: 'Grade 5', section: 'B', subjects: ['MATHEMATICS'] });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/already teaches Mathematics in Grade 5 B/);
    const bad = await request(app).post(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN)).send({ grade: 'Grade 5', section: 'B', subjects: ['Quantum Physics'] });
    expect(bad.status).toBe(400);
    const archived = await request(app).post(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN)).send({ grade: 'Grade 7', section: 'A', subjects: ['Mathematics'] });
    expect(archived.status).toBe(404);
    const other = await request(app).post(`/school-admin/teachers/${STRANGER}/assignments`).set(as(ADMIN)).send({ grade: 'Grade 5', section: 'B', subjects: ['Mathematics'] });
    expect(other.status).toBe(404);
  });

  test('a subject teacher (no timetable periods yet) can open the class page; a teacher of another section cannot', async () => {
    const r = await request(app).get('/class-portfolio/workspace?grade=Grade 5&section=B').set(as('priya@alpha.test'));
    expect(r.status).toBe(200);
    expect(r.body.role).toEqual({ homeClass: false, subjects: ['Mathematics', 'Science'] });
    expect(r.body.students.map((s) => s.id)).toEqual([KID_5B]);
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 5&section=A').set(as('priya@alpha.test'))).status).toBe(403);
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 5&section=B').set(as('ravi@alpha.test'))).status).toBe(403);
    // Writing to the class feed stays with the Home Class teacher.
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 3&section=A').set(as('priya@alpha.test'))).body.role).toEqual({ homeClass: true, subjects: [] });
  });

  test('timetable status and removal impact; removal is refused while periods exist', async () => {
    const list = (await request(app).get(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN))).body.teaching;
    const maths = list.find((a) => a.subject === 'Mathematics');
    expect(maths.timetable).toMatchObject({ status: 'none', periodsPerWeek: 0 });
    // Publish a 5 B timetable where Priya teaches Maths on Monday P1 (as the timetable service would).
    await mockDb.client.db.exec(`
      insert into timetable_versions (school_id, kind, grade, section, target_key, version_no, status, period_defs, entries, source)
      values ('${S}', 'class', 'Grade 5', 'B', 'class:Grade 5|B', 1, 'draft',
        '[{"id":"p1","code":"P1","start":"08:00","end":"08:45","type":"class"}]',
        '[{"id":"e1","day":"MON","periodId":"p1","periodCode":"P1","type":"class","subject":"Mathematics","teacherId":"${PRIYA}"}]', 'edit');
      select timetable_publish('${S}', array[(select id from timetable_versions where target_key = 'class:Grade 5|B')], null, null, 'admin', '2026-12-04');
    `);
    const again = (await request(app).get(`/school-admin/teachers/${PRIYA}/assignments`).set(as(ADMIN))).body.teaching.find((a) => a.subject === 'Mathematics');
    expect(again.timetable).toMatchObject({ status: 'scheduled', periodsPerWeek: 1 });
    const impact = await request(app).get(`/school-admin/teachers/${PRIYA}/assignments/${again.id}/impact`).set(as(ADMIN));
    expect(impact.body).toMatchObject({ hasPeriods: true, periodsPerWeek: 1, periods: [expect.objectContaining({ day: 'MON', periodCode: 'P1', start: '08:00' })] });
    const del = await request(app).delete(`/school-admin/teachers/${PRIYA}/assignments/${again.id}?revision=${again.revision}`).set(as(ADMIN));
    expect(del.status).toBe(409);
    expect(del.body.hasPeriods).toBe(true);
    expect((await q(`select status from teacher_class_assignments where id = '${again.id}'`))[0].status).toBe('active');
    state.science = list.find((a) => a.subject === 'Science');
  });

  test('rename a subject (revision-checked) and remove one without periods; access ends on the next request', async () => {
    const s = state.science;
    const stale = await request(app).patch(`/school-admin/teachers/${PRIYA}/assignments/${s.id}`).set(as(ADMIN)).send({ subject: 'English', revision: s.revision + 5 });
    expect(stale.status).toBe(409);
    const ok = await request(app).patch(`/school-admin/teachers/${PRIYA}/assignments/${s.id}`).set(as(ADMIN)).send({ subject: 'English', revision: s.revision });
    expect(ok.status).toBe(200);
    expect((await q(`select subject from teacher_student where teacher_id = '${PRIYA}' and student_id = '${KID_5B}' order by subject`)).map((r) => r.subject)).toEqual(['English', 'Mathematics']);
    const del = await request(app).delete(`/school-admin/teachers/${PRIYA}/assignments/${s.id}?revision=${s.revision + 1}`).set(as(ADMIN));
    expect(del.status).toBe(200);
    expect((await q(`select subject from teacher_student where teacher_id = '${PRIYA}' and student_id = '${KID_5B}'`)).map((r) => r.subject)).toEqual(['Mathematics']);
    const ws = await request(app).get('/class-portfolio/workspace?grade=Grade 5&section=B').set(as('priya@alpha.test'));
    expect(ws.body.role.subjects).toEqual(['Mathematics']);
  });

  test('changing the Home Class teacher removes the previous teacher\'s homeroom access at once', async () => {
    const stale = await request(app).patch('/school-admin/grades/Grade 3/sections/A/class-teacher').set(as(ADMIN)).send({ teacherEmail: 'ravi@alpha.test', expectedTeacherEmail: 'someone@else.test' });
    expect(stale.status).toBe(409);
    const r = await request(app).patch('/school-admin/grades/Grade 3/sections/A/class-teacher').set(as(ADMIN)).send({ teacherEmail: 'ravi@alpha.test', expectedTeacherEmail: 'priya@alpha.test' });
    expect(r.status).toBe(200);
    const links = await q(`select teacher_id from teacher_student where student_id = '${KID_3A}' and subject = 'Homeroom'`);
    expect(links.map((l) => l.teacher_id)).toEqual([RAVI]);
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 3&section=A').set(as('priya@alpha.test'))).status).toBe(403);
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 3&section=A').set(as('ravi@alpha.test'))).body.role.homeClass).toBe(true);
  });

  test('the subject profile is saved by the admin endpoint and grants no class access by itself', async () => {
    const r = await request(app).put(`/school-admin/teachers/${RAVI}/profile-subjects`).set(as(ADMIN)).send({ teaches: [{ curriculum: 'IB PYP', grade: 'Grade 5', subjects: ['Mathematics', 'Mathematics'] }] });
    expect(r.status).toBe(200);
    const [pref] = await q("select data from user_preferences where user_email = 'ravi@alpha.test'");
    expect(pref.data.teaches).toEqual([{ curriculum: 'IB PYP', grade: 'Grade 5', subjects: ['Mathematics'] }]);
    expect((await request(app).get('/class-portfolio/workspace?grade=Grade 5&section=B').set(as('ravi@alpha.test'))).status).toBe(403);
    expect((await request(app).put(`/school-admin/teachers/${RAVI}/profile-subjects`).set(as('ravi@alpha.test')).send({ teaches: [] })).status).toBe(403);
  });
});
