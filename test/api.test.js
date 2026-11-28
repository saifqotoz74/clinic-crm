'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, toCsv } = require('../lib/app');
const { createSqlite } = require('../lib/db-sqlite');

async function setup() {
  const app = createApp(createSqlite(':memory:'), { secret: 'test-secret-test-secret' });
  const call = async (method, path, body, token, query) => {
    const r = await app.handle({ method, path, body, query: query || {}, headers: token ? { authorization: 'Bearer ' + token } : {} });
    return { status: r.status, body: r.json, text: r.text, headers: r.headers };
  };
  const admin = (await call('POST', '/api/setup', { name: 'Admin', username: 'admin', password: 'admin-pass-1' })).body.token;
  const mk = async (username, role) => {
    const r = await call('POST', '/api/users', { username, name: username, role, password: 'password-' + username }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { id: r.body.id, token: (await call('POST', '/api/login', { username, password: 'password-' + username })).body.token };
  };
  return { call, admin, a1: await mk('amal', 'agent'), a2: await mk('bassem', 'agent'), v: await mk('viewer1', 'viewer') };
}
const lead = (o) => Object.assign({ name: 'Sara Hany', phone: '0100 111 2222', source: 'Facebook', interest: 'Braces', value: 4500 }, o);

test('setup, login, lockout', async () => {
  const { call } = await setup();
  assert.equal((await call('GET', '/api/leads')).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/login', { username: 'admin', password: 'bad' + i })).status, 401);
  assert.equal((await call('POST', '/api/login', { username: 'admin', password: 'admin-pass-1' })).status, 429);
});

test('agents create leads they own; viewer cannot write; phone is unique', async () => {
  const { call, a1, v } = await setup();
  const r = await call('POST', '/api/leads', lead(), a1.token);
  assert.equal(r.status, 200);
  assert.equal((await call('POST', '/api/leads', lead({ name: 'Other' }), a1.token)).status, 409, 'same phone, spaces ignored');
  assert.equal((await call('POST', '/api/leads', lead({ phone: '0100-111-2222' }), a1.token)).status, 409);
  assert.equal((await call('POST', '/api/leads', lead({ phone: '0100 999' }), v.token)).status, 403);
  assert.equal((await call('GET', '/api/leads', null, v.token)).body.leads.length, 1);
  const g = (await call('GET', '/api/leads/' + r.body.id, null, v.token)).body;
  assert.equal(g.lead.owner_id, a1.id);
  assert.equal(g.lead.value, 450000);
});

test('an agent cannot touch another agent\'s lead, admin can reassign, agent can claim unassigned', async () => {
  const { call, admin, a1, a2 } = await setup();
  const mine = (await call('POST', '/api/leads', lead(), a1.token)).body.id;
  assert.equal((await call('PATCH', '/api/leads/' + mine, { status: 'contacted' }, a2.token)).status, 403);
  assert.equal((await call('POST', `/api/leads/${mine}/notes`, { text: 'hi' }, a2.token)).status, 403);
  assert.equal((await call('POST', `/api/leads/${mine}/tasks`, { title: 'call', due: '2026-12-01' }, a2.token)).status, 403);
  assert.equal((await call('PATCH', '/api/leads/' + mine, { owner_id: a2.id }, a1.token)).status, 403, 'agent cannot hand off');
  assert.equal((await call('PATCH', '/api/leads/' + mine, { owner_id: a2.id }, admin)).status, 200);
  assert.equal((await call('PATCH', '/api/leads/' + mine, { status: 'contacted' }, a2.token)).status, 200);
  const free = (await call('POST', '/api/leads', lead({ phone: '0111' }), admin)).body.id;
  assert.equal((await call('PATCH', '/api/leads/' + free, { owner_id: a1.id }, a1.token)).status, 200, 'claim');
  assert.equal((await call('PATCH', '/api/leads/' + free, { owner_id: a2.id }, a2.token)).status, 403, 'already claimed');
});

test('status rules: lost needs a reason, reason cleared when reopened', async () => {
  const { call, a1 } = await setup();
  const id = (await call('POST', '/api/leads', lead(), a1.token)).body.id;
  assert.equal((await call('PATCH', '/api/leads/' + id, { status: 'lost' }, a1.token)).status, 400);
  assert.equal((await call('PATCH', '/api/leads/' + id, { status: 'lost', lost_reason: 'Too expensive' }, a1.token)).status, 200);
  assert.equal((await call('GET', '/api/leads/' + id, null, a1.token)).body.lead.lost_reason, 'Too expensive');
  await call('PATCH', '/api/leads/' + id, { status: 'new' }, a1.token);
  assert.equal((await call('GET', '/api/leads/' + id, null, a1.token)).body.lead.lost_reason, '');
  assert.equal((await call('PATCH', '/api/leads/' + id, { status: 'won' }, a1.token)).status, 400);
});

test('notes and tasks, overdue counts, completing a task', async () => {
  const { call, a1 } = await setup();
  const id = (await call('POST', '/api/leads', lead(), a1.token)).body.id;
  await call('POST', `/api/leads/${id}/notes`, { text: 'Asked about price' }, a1.token);
  const t1 = (await call('POST', `/api/leads/${id}/tasks`, { title: 'Call back', due: '2026-11-01' }, a1.token)).body.id;
  await call('POST', `/api/leads/${id}/tasks`, { title: 'Send quote', due: '2026-12-10' }, a1.token);
  assert.equal((await call('POST', `/api/leads/${id}/tasks`, { title: 'x', due: 'soon' }, a1.token)).status, 400);
  assert.equal((await call('POST', `/api/leads/${id}/notes`, { text: '   ' }, a1.token)).status, 400);
  let d = (await call('GET', '/api/dashboard', null, a1.token, { today: '2026-12-01' })).body;
  assert.equal(d.overdue, 1);
  assert.equal((await call('PATCH', '/api/tasks/' + t1, { done: true }, a1.token)).status, 200);
  d = (await call('GET', '/api/dashboard', null, a1.token, { today: '2026-12-01' })).body;
  assert.equal(d.overdue, 0);
  assert.equal((await call('GET', '/api/tasks', null, a1.token, { mine: '1' })).body.tasks.length, 1);
  assert.equal((await call('GET', '/api/leads/' + id, null, a1.token)).body.notes.length, 1);
});

test('dashboard: pipeline counts, value and win rate', async () => {
  const { call, a1 } = await setup();
  const mkl = async (p, status, extra) => { const id = (await call('POST', '/api/leads', lead({ phone: p }), a1.token)).body.id; if (status) await call('PATCH', '/api/leads/' + id, Object.assign({ status }, extra), a1.token); };
  await mkl('1'); await mkl('2', 'visited'); await mkl('3', 'visited'); await mkl('4', 'lost', { lost_reason: 'x' });
  const d = (await call('GET', '/api/dashboard', null, a1.token)).body;
  assert.equal(d.by_status.new.n, 1);
  assert.equal(d.by_status.visited.n, 2);
  assert.equal(d.win_rate, 67);
  assert.equal(d.by_status.visited.value, 900000);
});

test('search treats % as text, filters by status and owner', async () => {
  const { call, a1, a2 } = await setup();
  await call('POST', '/api/leads', lead({ name: '100% Sure', phone: '5' }), a1.token);
  await call('POST', '/api/leads', lead({ name: 'Mona', phone: '6' }), a2.token);
  assert.equal((await call('GET', '/api/leads', null, a1.token, { q: '%' })).body.leads.length, 1);
  assert.equal((await call('GET', '/api/leads', null, a1.token, { owner: String(a2.id) })).body.leads.length, 1);
  assert.equal((await call('GET', '/api/leads', null, a1.token, { status: 'nope' })).status, 400);
});

test('users: last admin protected; disabled user loses access; roles validated', async () => {
  const { call, admin, a1 } = await setup();
  const me = (await call('GET', '/api/me', null, admin)).body;
  assert.equal((await call('PATCH', '/api/users/' + me.id, { active: false }, admin)).status, 409);
  assert.equal((await call('GET', '/api/users', null, a1.token)).status, 403);
  assert.equal((await call('POST', '/api/users', { username: 'zed', name: 'z', role: 'doctor', password: 'password-zed' }, admin)).status, 400);
  await call('PATCH', '/api/users/' + a1.id, { active: false }, admin);
  assert.equal((await call('GET', '/api/leads', null, a1.token)).status, 401);
});

test('export: csv, injection-safe, notes hidden from viewers, audited', async () => {
  const { call, admin, a1, v } = await setup();
  await call('POST', '/api/leads', lead({ name: '=cmd|calc' }), a1.token);
  const r = await call('GET', '/api/export/leads', null, v.token);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("'=cmd|calc"));
  assert.ok(r.text.includes('4500.00'));
  assert.equal((await call('GET', '/api/export/notes', null, v.token)).status, 403);
  assert.equal((await call('GET', '/api/export/tasks', null, a1.token)).status, 200);
  assert.ok((await call('GET', '/api/audit', null, admin)).body.audit.some((x) => x.action === 'export'));
  assert.equal(toCsv(['a'], [{ a: 'x,y' }]), '\ufeffa\r\n"x,y"\r\n');
});
