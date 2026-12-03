// Pure helpers of services/studentEnrollment.js and the RPC-code -> HTTP map.
jest.mock('../../services/supabase', () => ({ from: jest.fn(), rpc: jest.fn() }));
const E = require('../../services/studentEnrollment');

describe('normalizeEmail', () => {
  test.each([
    ['  Riya@X.Test ', 'riya@x.test'],
    ['riya', null],
    ['riya@x', null],
    ['', null],
    [undefined, null],
    [`${'a'.repeat(250)}@x.test`, null],
  ])('%j -> %j', (raw, out) => expect(E.normalizeEmail(raw)).toBe(out));
});

describe('maskEmail', () => {
  test.each([
    ['ramesh.kumar@example.com', 'r******@example.com'],
    ['ab@x.test', 'a***@x.test'],
    ['a@x.test', 'a***@x.test'],
    ['not-an-email', ''],
  ])('%s -> %s', (email, out) => expect(E.maskEmail(email)).toBe(out));
});

describe('studentDisplayStatus', () => {
  test.each([
    ['active', true, null, 'invited'],
    ['active', true, '2026-12-01T00:00:00Z', 'active'], // signed in already
    ['active', false, null, 'active'],
    ['inactive', true, null, 'inactive'],
    ['archived', false, '2026-12-01T00:00:00Z', 'archived'],
  ])('%s / mustChange=%s / lastActive=%s -> %s', (db, must, last, out) => expect(E.studentDisplayStatus(db, must, last)).toBe(out));
});

describe('rpcFailure', () => {
  const res = () => { const r = { status: jest.fn(() => r), json: jest.fn(() => r) }; return r; };
  test.each([
    ['not_found', 404], ['already_enrolled', 409], ['enrolled_elsewhere', 409], ['admission_taken', 409],
    ['consent_required', 400], ['grade_required', 400], ['transfer_open', 409], ['something_new', 500],
  ])('%s -> %i', (code, status) => {
    const r = res();
    E.rpcFailure(r, { ok: false, code, studentId: 'x' });
    expect(r.status).toHaveBeenCalledWith(status);
    expect(r.json.mock.calls[0][0]).toMatchObject({ code: code.toUpperCase(), studentId: 'x' });
  });
});
