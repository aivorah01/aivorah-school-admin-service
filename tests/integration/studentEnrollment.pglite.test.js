// School Admin -> Students enrollment routes against a real Postgres (PGlite)
// running aivorah-db migration 0039: lookup, add existing student, transfer
// request/approve/reject/cancel, remove from school, counts, search, the old
// DELETE, authorization and rollback.
//
// Run with `npm run test:db` (PGlite needs node --experimental-vm-modules under
// Jest) and the aivorah-db repo for the migration: AIVORAH_DB_DIR, or a
// sibling ../aivorah-db checkout. Skipped, with a note, otherwise.
const fs = require('fs');
const path = require('path');

const MIGRATION_FILE = path.join(
  process.env.AIVORAH_DB_DIR || path.join(__dirname, '..', '..', '..', 'aivorah-db'),
  'supabase', 'migrations', '0039_student_school_enrollment.sql',
);
const VM_MODULES = `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS || ''}`.includes('--experimental-vm-modules');
const HAVE_MIGRATION = VM_MODULES && fs.existsSync(MIGRATION_FILE);

const mockDb = { client: null };
jest.mock('../../services/supabase', () => ({
  from: (...a) => mockDb.client.from(...a),
  rpc: (...a) => mockDb.client.rpc(...a),
}));
jest.mock('../../services/mailer', () => ({
  sendCredentialsEmail: jest.fn(() => Promise.resolve()),
  sendOwnAccountCredentialsEmail: jest.fn(() => Promise.resolve()),
  sendB2BConversionWelcomeEmail: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../services/firebaseAuth', () => ({ signUp: jest.fn(), deleteAccount: jest.fn() }));

const request = require('supertest');
const { createPgliteSupabase } = require('../helpers/pgliteSupabase');
const app = require('../../index');

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const KID = '10000000-0000-4000-8000-000000000001';
const SIB = '10000000-0000-4000-8000-000000000002';
const SOLO = '10000000-0000-4000-8000-000000000003';
const ADMIN_A = 'admin@alpha.test';
const ADMIN_B = 'admin@beta.test';

async function seed() {
  mockDb.client = await createPgliteSupabase(fs.readFileSync(MIGRATION_FILE, 'utf8'));
  await mockDb.client.db.exec(`
    insert into schools (id, name, curriculum, academic_structure) values
      ('${A}', 'Alpha School', 'CBSE', '{"grades":[{"name":"Grade 3","sections":[{"name":"A"},{"name":"B"}]},{"name":"Grade 5","sections":[{"name":"B"}]}]}'),
      ('${B}', 'Beta School', 'CBSE', '{"grades":[{"name":"Grade 3","sections":[{"name":"D","classTeacherEmail":"teach@beta.test"}]},{"name":"Grade 4","sections":[{"name":"C"}]}]}');
    insert into users (id, name, email, role, grade, section, school, school_id, admission_number, curriculum, last_active_at) values
      ('${KID}',  'Riya Sen',  'riya@x.test',  'student', 'Grade 3', 'A', 'Alpha School', '${A}', 'A-1', 'CBSE', now()),
      ('${SIB}',  'Kabir Sen', 'kabir@x.test', 'student', 'Grade 5', 'B', 'Alpha School', '${A}', 'A-2', 'CBSE', null),
      ('${SOLO}', 'Dev Rao',   'dev@x.test',   'student', 'Grade 4', null, null, null, null, 'CBSE', now());
    insert into users (name, email, role, school, school_id) values
      ('Admin A', '${ADMIN_A}', 'school_admin', 'Alpha School', '${A}'),
      ('Admin B', '${ADMIN_B}', 'school_admin', 'Beta School', '${B}'),
      ('Beta Teacher', 'teach@beta.test', 'teacher', 'Beta School', '${B}'),
      ('Sen Parent', 'sen.parent@x.test', 'parent', 'Alpha School', '${A}'),
      ('Riya Mum', 'riya.mum@x.test', 'parent', 'Alpha School', '${A}'),
      ('Rao Parent', 'rao.parent@x.test', 'parent', null, null);
    insert into parent_children (parent_email, child_id) values
      ('sen.parent@x.test', '${KID}'), ('sen.parent@x.test', '${SIB}'), ('riya.mum@x.test', '${KID}'), ('rao.parent@x.test', '${SOLO}');
    insert into user_preferences (user_email, data) values ('kabir@x.test', '{"mustChangePassword": true}');
  `);
}

const as = (admin) => ({
  get: (url) => request(app).get(`/school-admin${url}${url.includes('?') ? '&' : '?'}adminEmail=${admin}`),
  post: (url, body = {}) => request(app).post(`/school-admin${url}?adminEmail=${admin}`).send(body),
  del: (url) => request(app).delete(`/school-admin${url}?adminEmail=${admin}`),
});
const q = async (sql) => (await mockDb.client.db.query(sql)).rows;
const listEmails = async (admin) => (await as(admin).get('/students')).body.items.map((i) => i.email).sort();

const d = HAVE_MIGRATION ? describe : describe.skip;
if (!HAVE_MIGRATION) {
  // eslint-disable-next-line no-console
  console.log(`[studentEnrollment.pglite] skipped: run \`npm run test:db\` with ${MIGRATION_FILE} present (or AIVORAH_DB_DIR set)`);
}

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });

d('lookup-existing', () => {
  beforeEach(seed);

  test('unknown email and a non-student account look the same', async () => {
    const a = await as(ADMIN_B).post('/students/lookup-existing', { email: 'nobody@x.test' });
    const b = await as(ADMIN_B).post('/students/lookup-existing', { email: 'teach@beta.test' });
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ status: 'not_found' });
    expect(b.body).toEqual({ status: 'not_found' });
  });

  test('eligible: name, email, existing grade, masked guardian; never the raw guardian email', async () => {
    const r = await as(ADMIN_B).post('/students/lookup-existing', { email: '  DEV@x.test ' });
    expect(r.body).toEqual({
      status: 'eligible',
      student: { name: 'Dev Rao', email: 'dev@x.test', grade: 'Grade 4' },
      guardian: { name: 'Rao Parent', emailMasked: 'r******@x.test' },
      previouslyWithdrawn: false,
    });
    expect(JSON.stringify(r.body)).not.toContain('rao.parent@x.test');
  });

  test('enrolled elsewhere: no school, no guardian, no id', async () => {
    const r = await as(ADMIN_B).post('/students/lookup-existing', { email: 'riya@x.test' });
    expect(r.body).toEqual({ status: 'enrolled_elsewhere', student: { name: 'Riya Sen', email: 'riya@x.test' }, transfer: null });
  });

  test('already in this school gives the id for View Student Details', async () => {
    const r = await as(ADMIN_A).post('/students/lookup-existing', { email: 'riya@x.test' });
    expect(r.body).toEqual({ status: 'already_enrolled', archived: false, student: { id: KID, name: 'Riya Sen', email: 'riya@x.test' } });
  });

  test('invalid email 400, platform admin 403, rate limited 429, every lookup audited', async () => {
    expect((await as(ADMIN_B).post('/students/lookup-existing', { email: 'riya' })).status).toBe(400);
    process.env.ADMIN_EMAILS = 'root@aivorah.test';
    expect((await as('root@aivorah.test').post('/students/lookup-existing', { email: 'riya@x.test' })).status).toBe(403);
    delete process.env.ADMIN_EMAILS;
    for (let i = 0; i < 20; i++) await as(ADMIN_B).post('/students/lookup-existing', { email: `n${i}@x.test` });
    const limited = await as(ADMIN_B).post('/students/lookup-existing', { email: 'dev@x.test' });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect((await q(`select count(*)::int n from school_student_events where event = 'lookup' and actor_email = '${ADMIN_B}'`))[0].n).toBe(20);
    // another admin is not affected
    expect((await as(ADMIN_A).post('/students/lookup-existing', { email: 'dev@x.test' })).status).toBe(200);
  });
});

d('enroll-existing', () => {
  beforeEach(seed);

  test('adds the same account with the new placement; counts, list and parent follow', async () => {
    const before = (await as(ADMIN_B).get('/students/summary')).body;
    const r = await as(ADMIN_B).post('/students/enroll-existing', { email: 'dev@x.test', grade: 'Grade 4', section: 'C', admissionNumber: 'B-100' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, studentId: SOLO, grade: 'Grade 4', section: 'C', admissionNumber: 'B-100' });
    expect(await listEmails(ADMIN_B)).toEqual(['dev@x.test']);
    const after = (await as(ADMIN_B).get('/students/summary')).body;
    expect(after.total).toBe(before.total + 1);
    expect(after.active).toBe(before.active + 1); // has signed in before -> not "invited"
    expect((await q(`select count(*)::int n from users where email = 'dev@x.test'`))[0].n).toBe(1);
    expect((await q(`select school_id from users where email = 'rao.parent@x.test'`))[0].school_id).toBe(B);
    expect((await q(`select count(*)::int n from parent_children where child_id = '${SOLO}'`))[0].n).toBe(1);
  });

  test('admission number is generated when left blank; grade is required', async () => {
    expect((await as(ADMIN_B).post('/students/enroll-existing', { email: 'dev@x.test' })).status).toBe(400);
    const r = await as(ADMIN_B).post('/students/enroll-existing', { email: 'dev@x.test', grade: 'Grade 4' });
    expect(r.body.admissionNumber).toBe('BETA-1001');
  });

  test('class teacher of the chosen section gets the student on their roster', async () => {
    await as(ADMIN_B).post('/students/enroll-existing', { email: 'dev@x.test', grade: 'Grade 3', section: 'D' });
    const links = await q(`select subject from teacher_student where student_id = '${SOLO}'`);
    expect(links).toEqual([{ subject: 'Homeroom' }]);
  });

  test('duplicates and students of other schools are refused; nothing changes', async () => {
    const dup = await as(ADMIN_A).post('/students/enroll-existing', { email: 'riya@x.test', grade: 'Grade 3' });
    expect([dup.status, dup.body.code, dup.body.studentId]).toEqual([409, 'ALREADY_ENROLLED', KID]);
    const other = await as(ADMIN_B).post('/students/enroll-existing', { email: 'riya@x.test', grade: 'Grade 3' });
    expect([other.status, other.body.code]).toEqual([409, 'ENROLLED_ELSEWHERE']);
    expect((await q(`select school_id from users where id = '${KID}'`))[0].school_id).toBe(A);
    const staff = await as(ADMIN_B).post('/students/enroll-existing', { email: 'teach@beta.test', grade: 'Grade 3' });
    expect(staff.status).toBe(404);
    const clash = await as(ADMIN_A).post('/students/enroll-existing', { email: 'dev@x.test', grade: 'Grade 4', admissionNumber: 'A-1' });
    expect([clash.status, clash.body.code]).toEqual([409, 'ADMISSION_TAKEN']);
  });
});

d('transfer between schools', () => {
  beforeEach(seed);

  test('request -> current school approves -> student and counts move; account, history link and parents kept', async () => {
    const noConsent = await as(ADMIN_B).post('/students/transfer-requests', { email: 'riya@x.test', grade: 'Grade 3', section: 'D' });
    expect(noConsent.status).toBe(400);
    const req = await as(ADMIN_B).post('/students/transfer-requests', { email: 'riya@x.test', grade: 'Grade 3', section: 'D', admissionNumber: 'B-7', guardianConsent: true });
    expect(req.status).toBe(201);
    const id = req.body.requestId;

    const incoming = (await as(ADMIN_A).get('/students/transfer-requests')).body.incoming;
    expect(incoming).toEqual([expect.objectContaining({ id, status: 'pending', requestingSchool: 'Beta School',
      student: expect.objectContaining({ id: KID, name: 'Riya Sen', admissionNumber: 'A-1' }) })]);
    const outgoing = (await as(ADMIN_B).get('/students/transfer-requests')).body.outgoing;
    expect(outgoing).toEqual([expect.objectContaining({ id, status: 'pending', student: { id: null, name: 'Riya Sen', email: 'riya@x.test' } })]);
    expect((await as(ADMIN_A).get('/students/summary')).body.pendingTransferApprovals).toBe(1);
    // lookup now shows the open request as theirs
    expect((await as(ADMIN_B).post('/students/lookup-existing', { email: 'riya@x.test' })).body.transfer).toEqual({ id, status: 'pending', requestedByYou: true });

    // only the current school decides
    expect((await as(ADMIN_B).post(`/students/transfer-requests/${id}/approve`)).status).toBe(404);

    const ok = await as(ADMIN_A).post(`/students/transfer-requests/${id}/approve`);
    expect(ok.body).toEqual({ ok: true, status: 'completed', alreadyDone: false });
    expect(await listEmails(ADMIN_A)).toEqual(['kabir@x.test']);
    expect(await listEmails(ADMIN_B)).toEqual(['riya@x.test']);
    const [riya] = await q(`select id, grade, section, admission_number from users where email = 'riya@x.test'`);
    expect(riya).toEqual({ id: KID, grade: 'Grade 3', section: 'D', admission_number: 'B-7' });
    expect((await q(`select count(*)::int n from parent_children where child_id = '${KID}'`))[0].n).toBe(2);
    expect((await q(`select school_id from users where email = 'riya.mum@x.test'`))[0].school_id).toBe(B);
    expect((await q(`select school_id from users where email = 'sen.parent@x.test'`))[0].school_id).toBe(A);
    expect((await as(ADMIN_A).get(`/students/${KID}`)).status).toBe(404); // old school lost access
    expect((await as(ADMIN_B).get(`/students/${KID}`)).status).toBe(200);
    // retry is safe
    expect((await as(ADMIN_A).post(`/students/transfer-requests/${id}/approve`)).body.alreadyDone).toBe(true);
  });

  test('reject keeps the student; cancel is for the asking school only', async () => {
    const r1 = (await as(ADMIN_B).post('/students/transfer-requests', { email: 'riya@x.test', grade: 'Grade 3', guardianConsent: true })).body.requestId;
    expect((await as(ADMIN_A).post(`/students/transfer-requests/${r1}/reject`, { note: 'Not agreed' })).body.status).toBe('rejected');
    expect(await listEmails(ADMIN_A)).toEqual(['kabir@x.test', 'riya@x.test']);
    const r2 = (await as(ADMIN_B).post('/students/transfer-requests', { email: 'riya@x.test', grade: 'Grade 3', guardianConsent: true })).body.requestId;
    expect((await as(ADMIN_A).post(`/students/transfer-requests/${r2}/cancel`)).status).toBe(404);
    expect((await as(ADMIN_B).post(`/students/transfer-requests/${r2}/cancel`)).body.status).toBe('cancelled');
    expect((await as(ADMIN_B).post('/students/transfer-requests/not-a-uuid/cancel')).status).toBe(404);
  });
});

d('remove from school', () => {
  beforeEach(seed);

  test('ends the enrollment only: off the list, detail gone, account and parent link stay, can re-enroll', async () => {
    const before = (await as(ADMIN_A).get('/students/summary')).body.total;
    const r = await as(ADMIN_A).post(`/students/${KID}/remove-from-school`, { reason: 'Moved city' });
    expect(r.body).toEqual({ ok: true, guardiansRevoked: 1 });
    expect(await listEmails(ADMIN_A)).toEqual(['kabir@x.test']);
    expect((await as(ADMIN_A).get('/students/summary')).body.total).toBe(before - 1);
    expect((await as(ADMIN_A).get(`/students/${KID}`)).status).toBe(404);
    const [riya] = await q(`select id, school_id, status from users where email = 'riya@x.test'`);
    expect(riya).toEqual({ id: KID, school_id: null, status: 'active' });
    expect((await q(`select count(*)::int n from parent_children where child_id = '${KID}'`))[0].n).toBe(2);
    expect((await q(`select school_id from users where email = 'riya.mum@x.test'`))[0].school_id).toBeNull();
    expect((await q(`select school_id from users where email = 'sen.parent@x.test'`))[0].school_id).toBe(A);

    const activity = (await as(ADMIN_A).get(`/students/${KID}/activity`)).body;
    expect(activity.items[0]).toMatchObject({ event: 'removed', label: 'Removed from school', by: ADMIN_A, details: { reason: 'Moved city' } });

    const look = (await as(ADMIN_B).post('/students/lookup-existing', { email: 'riya@x.test' })).body;
    expect([look.status, look.previouslyWithdrawn]).toEqual(['eligible', true]);
    expect((await as(ADMIN_B).post('/students/enroll-existing', { email: 'riya@x.test', grade: 'Grade 3' })).status).toBe(200);
    // Beta sees only its own events about Riya
    expect((await as(ADMIN_B).get(`/students/${KID}/activity`)).body.items.map((i) => i.event)).toEqual(['enrolled_existing']);
  });

  test('another school, a platform admin, or a bad id cannot remove', async () => {
    expect((await as(ADMIN_B).post(`/students/${KID}/remove-from-school`)).status).toBe(404);
    process.env.ADMIN_EMAILS = 'root@aivorah.test';
    expect((await as('root@aivorah.test').post(`/students/${KID}/remove-from-school`)).status).toBe(403);
    delete process.env.ADMIN_EMAILS;
    expect((await as('nobody@x.test').post(`/students/${KID}/remove-from-school`)).status).toBe(403);
    expect((await as(ADMIN_A).post('/students/xyz/remove-from-school')).status).toBe(404);
    expect((await q(`select school_id from users where id = '${KID}'`))[0].school_id).toBe(A);
  });

  test('permanent delete is gone: 410 and the account stays', async () => {
    const r = await as(ADMIN_A).del(`/students/${KID}`);
    expect([r.status, r.body.code]).toEqual([410, 'USE_REMOVE_FROM_SCHOOL']);
    expect((await q(`select count(*)::int n from users where id = '${KID}'`))[0].n).toBe(1);
  });

  test('a database failure part-way changes nothing and says so', async () => {
    await mockDb.client.db.exec(`
      create function boom() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$;
      create trigger boom before insert on school_student_events for each row execute function boom();`);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await as(ADMIN_A).post(`/students/${KID}/remove-from-school`);
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/Nothing was changed/);
    expect((await q(`select school_id, admission_number from users where id = '${KID}'`))[0]).toEqual({ school_id: A, admission_number: 'A-1' });
    expect((await q(`select school_id from users where email = 'riya.mum@x.test'`))[0].school_id).toBe(A);
    console.error.mockRestore();
  });
});

d('students list and summary', () => {
  beforeEach(seed);

  test('summary: roster counts, grades and sections from the school structure', async () => {
    expect((await as(ADMIN_A).get('/students/summary')).body).toEqual({
      total: 2, active: 1, invited: 1, inactive: 0, archived: 0, grades: 2, sections: 3, pendingTransferApprovals: 0,
    });
  });

  test('search matches name, email or admission number, and filters combine', async () => {
    const s = async (qs) => (await as(ADMIN_A).get(`/students?${qs}`)).body.items.map((i) => i.email);
    expect(await s('search=kabir%40x')).toEqual(['kabir@x.test']);
    expect(await s('search=A-1')).toEqual(['riya@x.test']);
    expect(await s('search=sen&grade=Grade%205')).toEqual(['kabir@x.test']);
    expect(await s('search=sen&status=invited')).toEqual(['kabir@x.test']);
    expect(await s('search=%2C(name.eq.x)')).toEqual([]); // filter syntax is not interpreted
  });
});
