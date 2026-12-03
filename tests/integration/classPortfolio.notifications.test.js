const { makeSupabaseMock } = require('../helpers/supabaseMock');
const mockSb = makeSupabaseMock();
jest.mock('../../services/supabase', () => mockSb.supabase);
jest.mock('../../services/firebaseToken', () => ({
  verifyIdToken: jest.fn(async () => ({ email: 'teacher@school.test' })),
}));
jest.mock('../../services/classAccess', () => ({
  requireHomeroomTeacher: jest.fn(() => Promise.resolve({ ok: true })),
  getUserContext: jest.fn(() => Promise.resolve({ id: 't1', role: 'teacher', school_id: 'school-1', email: 'teacher@school.test' })),
  canViewClass: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../../services/classPostNotifications', () => ({
  notifyClassPost: jest.fn(() => Promise.resolve({ ok: true })),
  clearClassPostNotifications: jest.fn(() => Promise.resolve({ ok: true })),
}));

const request = require('supertest');
const express = require('express');
const app = express();
app.use(express.json());
app.use('/class-portfolio', require('../../routes/classPortfolio'));
const { notifyClassPost, clearClassPostNotifications } = require('../../services/classPostNotifications');
const { getUserContext } = require('../../services/classAccess');
const authenticate = (req) => req.set('Authorization', 'Bearer test-token');

const ROW = { id: 'post-1', school_id: 'school-1', grade: 'Grade 5', section: 'A', caption: 'Hi', created_by: 'teacher@school.test', created_at: '2026-10-13T09:00:00Z' };

beforeEach(() => { mockSb.reset(); jest.clearAllMocks(); });

test('publishing a new post notifies the class', async () => {
  mockSb.setRpc({ data: { ...ROW, status: 'published' }, error: null });
  const res = await authenticate(request(app).post('/class-portfolio/posts'))
    .send({ teacherEmail: 'teacher@school.test', grade: 'Grade 5', section: 'A', caption: 'Hi', status: 'published' });
  expect(res.status).toBe(201);
  expect(notifyClassPost).toHaveBeenCalledWith(expect.objectContaining({ id: 'post-1', status: 'published' }));
});

test('saving a draft does not notify; publishing it later does', async () => {
  mockSb.setTable('class_portfolio_posts', { data: { ...ROW, status: 'draft' }, error: null });
  mockSb.setRpc({ data: { ...ROW, status: 'draft' }, error: null });
  await authenticate(request(app).post('/class-portfolio/posts'))
    .send({ teacherEmail: 'teacher@school.test', grade: 'Grade 5', section: 'A', caption: 'Hi' });
  expect(notifyClassPost).not.toHaveBeenCalled();

  const res = await authenticate(request(app).post('/class-portfolio/posts/post-1/publish')).send({ teacherEmail: 'teacher@school.test' });
  expect(res.status).toBe(200);
  expect(notifyClassPost).toHaveBeenCalledWith(expect.objectContaining({ id: 'post-1', status: 'published' }));
});

test('deleting a post clears its notifications', async () => {
  mockSb.setTable('class_portfolio_posts', { data: { ...ROW, status: 'published' }, error: null });
  const res = await authenticate(request(app).delete('/class-portfolio/posts/post-1')).send({ teacherEmail: 'teacher@school.test' });
  expect(res.status).toBe(200);
  expect(clearClassPostNotifications).toHaveBeenCalledWith('post-1');
});

test('requires Firebase identity even when the caller supplies an email', async () => {
  const res = await request(app).get('/class-portfolio/posts?grade=Grade%205&section=A&userEmail=teacher@school.test');
  expect(res.status).toBe(401);
  expect(getUserContext).not.toHaveBeenCalled();
});

test('class workspace derives the roster, assignment completion, upcoming events and learning outcomes', async () => {
  mockSb.setTable('users', { data: [{ id: 'student-1', name: 'Asha' }] });
  mockSb.setTable('schools', { data: { academic_year: '2026-27' } });
  mockSb.setTable('assignments', [
    { data: [{ id: 'a1', title: 'Energy', due_date: '2099-01-01', status: 'pending', success_criteria: ['Explain energy transfer'], atl_skill: 'Research' }] },
    { data: [{ id: 'a2', title: 'Notes', status: 'completed' }] },
  ]);
  mockSb.setTable('schedule_events', { data: [{ id: 'e1', title: 'Discussion', event_date: '2099-01-02', start_time: '10:00' }] });
  const res = await authenticate(request(app).get('/class-portfolio/workspace?grade=Grade%205&section=A'));
  expect(res.status).toBe(200);
  expect(res.body).toEqual(expect.objectContaining({
    students: [{ id: 'student-1', name: 'Asha' }], academicYear: '2026-27', assignmentCount: 2,
    completedAssignments: 1, learningOutcomes: ['Explain energy transfer'], skills: ['Research'],
    upcoming: [expect.objectContaining({ id: 'a1', type: 'assignment' }), expect.objectContaining({ id: 'e1', type: 'event' })],
  }));
});

test('saves post visibility, evidence and tags atomically under the token owner', async () => {
  mockSb.setTable('users', { data: [{ id: 'student-1' }], error: null });
  mockSb.setRpc({ data: { ...ROW, status: 'published', visibility: 'private', kind: 'project', learning_outcomes: ['Test a hypothesis'] }, error: null });
  const res = await authenticate(request(app).post('/class-portfolio/posts')).send({
    teacherEmail: 'someone@else.test', grade: 'Grade 5', section: 'A', caption: 'Hi',
    status: 'published', visibility: 'private', kind: 'project',
    studentIds: ['student-1'], learningOutcomes: [' Test a hypothesis ', 'Test a hypothesis'],
  });
  expect(res.status).toBe(201);
  expect(mockSb.supabase.rpc).toHaveBeenCalledWith('save_class_portfolio_post', expect.objectContaining({
    post_data: expect.objectContaining({ created_by: 'teacher@school.test', visibility: 'private', kind: 'project', learning_outcomes: ['Test a hypothesis'] }),
    tags: ['student-1'],
  }));
  expect(notifyClassPost).not.toHaveBeenCalled();
});

test('rejects student tags outside the class before saving', async () => {
  mockSb.setTable('users', { data: [], error: null });
  const res = await authenticate(request(app).post('/class-portfolio/posts')).send({
    grade: 'Grade 5', section: 'A', caption: 'Hi', studentIds: ['other-student'],
  });
  expect(res.status).toBe(400);
  expect(mockSb.supabase.rpc).not.toHaveBeenCalled();
});

test('editing a draft retains attachments by server-owned ID and publishes the updated post', async () => {
  mockSb.setTable('class_portfolio_posts', { data: { id: 'post-1' } });
  mockSb.setTable('class_portfolio_attachments', { data: [{ id: 'a1', url: 'https://cdn.test/original.jpg', file_type: 'image' }] });
  mockSb.setRpc({ data: { ...ROW, status: 'published', caption: 'Updated' } });
  const res = await authenticate(request(app).put('/class-portfolio/posts/post-1')).send({
    grade: 'Grade 5', section: 'A', caption: 'Updated', status: 'published',
    attachments: [{ id: 'a1', url: 'https://other.test/forged.jpg' }],
  });
  expect(res.status).toBe(200);
  expect(mockSb.supabase.rpc).toHaveBeenCalledWith('save_class_portfolio_post', expect.objectContaining({
    draft_id: 'post-1',
    media: [expect.objectContaining({ url: 'https://cdn.test/original.jpg' })],
  }));
  expect(notifyClassPost).toHaveBeenCalledWith(expect.objectContaining({ caption: 'Updated' }));
});

test('a private post is absent from classmates’ feeds and cannot be opened by ID', async () => {
  const student = { id: 's1', email: 'student@school.test', role: 'student', school_id: 'school-1' };
  const privatePost = { ...ROW, status: 'published', visibility: 'private' };
  getUserContext.mockResolvedValueOnce(student).mockResolvedValueOnce(student).mockResolvedValueOnce(student);
  mockSb.setTable('class_portfolio_posts', [{ data: [privatePost] }, { data: privatePost }]);
  const list = await authenticate(request(app).get('/class-portfolio/posts?grade=Grade%205&section=A'));
  expect(list.body.posts).toEqual([]);
  expect((await authenticate(request(app).get('/class-portfolio/posts/post-1/comments'))).status).toBe(404);
  expect((await authenticate(request(app).post('/class-portfolio/posts/post-1/like'))).status).toBe(404);
});
