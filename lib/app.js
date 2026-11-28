'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const SCHEMA = require('./schema');
const pbkdf2 = promisify(crypto.pbkdf2);

const ITER = 120000;
const SESSION_HOURS = 12;
const ROLES = ['admin', 'agent', 'viewer'];
const STATUSES = ['new', 'contacted', 'booked', 'visited', 'lost'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);

// ---------- helpers ----------
const nowIso = () => new Date().toISOString();
function b64u(buf) { return Buffer.from(buf).toString('base64url'); }

async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = await pbkdf2(pw, salt, ITER, 32, 'sha256');
  return ['pbkdf2', ITER, salt.toString('base64'), h.toString('base64')].join('$');
}
async function checkPw(pw, stored) {
  const [kind, it, salt, hash] = String(stored).split('$');
  if (kind !== 'pbkdf2') return false;
  const h = await pbkdf2(pw, Buffer.from(salt, 'base64'), Number(it), 32, 'sha256');
  const a = Buffer.from(hash, 'base64');
  return a.length === h.length && crypto.timingSafeEqual(a, h);
}
function sign(secret, payload) {
  const body = b64u(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(secret, token) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}

function str(v, name, { max = 200, required = false } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw bad(name + ' must be text');
  v = v.trim();
  if (required && !v) throw bad(name + ' is required');
  if (v.length > max) throw bad(name + ' is too long');
  return v;
}
function int(v, name, { min = 0, max = 1e9, required = true } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw bad(name + ' is required'); return null; }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(name + ' is invalid');
  return n;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function date(v, name, required = true) {
  if (!v && !required) return '';
  if (typeof v !== 'string' || !DATE_RE.test(v) || isNaN(Date.parse(v + 'T00:00:00Z'))) throw bad(name + ' must be YYYY-MM-DD');
  return v;
}
function addMinutes(local, minutes) {
  const d = new Date(local + ':00Z');
  d.setUTCMinutes(d.getUTCMinutes() + minutes);
  return d.toISOString().slice(0, 16);
}
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // block spreadsheet formula injection
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(cols, rows) {
  return '\ufeff' + [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}
const money = (c) => (c / 100).toFixed(2);

function need(user, roles) {
  if (!user) throw new HttpError(401, 'Sign in required');
  if (!roles.includes(user.role)) throw new HttpError(403, 'Your role cannot do this');
}

// ---------- app ----------
function createApp(db, { secret }) {
  if (!secret || secret.length < 16) throw new Error('SESSION_SECRET must be at least 16 characters');
  let ready = null;
  const init = () => (ready ||= (async () => { for (const s of SCHEMA) await db.query(s); })().catch((e) => { ready = null; throw e; }));

  async function audit(user, action, entity, entityId, detail = '') {
    try { await db.query('INSERT INTO audit(ts,user_id,action,entity,entity_id,detail) VALUES (?,?,?,?,?,?)', [nowIso(), user ? user.id : null, action, entity, entityId, detail]); } catch { /* audit must not break the request */ }
  }
  const one = async (sql, args) => (await db.query(sql, args)).rows[0] || null;

  async function authenticate(headers) {
    const h = headers.authorization || headers.Authorization || '';
    const m = /^Bearer (.+)$/.exec(h);
    if (!m) return null;
    const p = verify(secret, m[1]);
    if (!p) return null;
    const u = await one('SELECT id, username, name, role, active FROM users WHERE id = ?', [p.uid]);
    if (!u || !u.active) return null;
    return u;
  }
  const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name, role: u.role, active: !!u.active });
  const sessionFor = (u) => ({ token: sign(secret, { uid: u.id, exp: Date.now() + SESSION_HOURS * 3600e3 }), user: publicUser(u) });

  function validatePassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8) throw bad('Password must be at least 8 characters');
    if (pw.length > 200) throw bad('Password is too long');
  }
  function validateUsername(u) {
    u = str(u, 'username', { required: true, max: 40 }).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(u)) throw bad('Username: 3 to 40 letters, numbers, dot, dash or underscore');
    return u;
  }

  const routes = [];
  const route = (method, pattern, roles, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), roles, fn });

  // ----- public -----
  route('GET', '/health', null, async () => ({ ok: true }));
  route('GET', '/setup-status', null, async () => {
    const r = await one('SELECT COUNT(*) AS n FROM users');
    return { needs_setup: r.n === 0 };
  });
  route('POST', '/setup', null, async ({ body }) => {
    const name = str(body.name, 'name', { required: true, max: 80 });
    const username = validateUsername(body.username);
    validatePassword(body.password);
    const pw = await hashPw(body.password);
    const r = await db.query(
      "INSERT INTO users(username,name,role,pw,active,created_at) SELECT ?,?,'admin',?,1,? WHERE NOT EXISTS (SELECT 1 FROM users)",
      [username, name, pw, nowIso()]);
    if (!r.changes) throw new HttpError(409, 'Setup is already done');
    const u = await one('SELECT * FROM users WHERE username = ?', [username]);
    await audit(u, 'setup', 'user', u.id);
    return sessionFor(u);
  });
  route('POST', '/login', null, async ({ body }) => {
    const username = str(body.username, 'username', { required: true, max: 40 }).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    const att = await one('SELECT * FROM login_attempts WHERE username = ?', [username]);
    if (att && att.locked_until && att.locked_until > nowIso()) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
    const u = await one('SELECT * FROM users WHERE username = ?', [username]);
    // run the hash even for unknown users so timing does not reveal them
    const ok = u ? await checkPw(password, u.pw) : (await checkPw(password, 'pbkdf2$1000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), false);
    if (!ok || !u.active) {
      const fails = (att ? att.fails : 0) + 1;
      const lock = fails >= 5 ? new Date(Date.now() + 10 * 60e3).toISOString() : '';
      await db.query('INSERT INTO login_attempts(username,fails,locked_until) VALUES (?,?,?) ON CONFLICT(username) DO UPDATE SET fails=excluded.fails, locked_until=excluded.locked_until', [username, lock ? 0 : fails, lock]);
      throw new HttpError(401, 'Wrong username or password');
    }
    await db.query('DELETE FROM login_attempts WHERE username = ?', [username]);
    await audit(u, 'login', 'user', u.id);
    return sessionFor(u);
  });

  // ----- any signed in user -----
  const ALL = ROLES;
  route('GET', '/me', ALL, async ({ user }) => publicUser(user));
  route('POST', '/password', ALL, async ({ user, body }) => {
    validatePassword(body.new_password);
    const u = await one('SELECT * FROM users WHERE id = ?', [user.id]);
    if (!(await checkPw(String(body.current_password || ''), u.pw))) throw new HttpError(403, 'Current password is wrong');
    await db.query('UPDATE users SET pw = ? WHERE id = ?', [await hashPw(body.new_password), user.id]);
    await audit(user, 'password_change', 'user', user.id);
    return { ok: true };
  });

  // ----- users (admin) -----
  route('GET', '/users', ['admin'], async () => ({ users: (await db.query('SELECT id, username, name, role, active, created_at FROM users ORDER BY name')).rows }));
  route('POST', '/users', ['admin'], async ({ user, body }) => {
    const username = validateUsername(body.username);
    const name = str(body.name, 'name', { required: true, max: 80 });
    if (!ROLES.includes(body.role)) throw bad('role is invalid');
    validatePassword(body.password);
    try {
      const r = await db.query('INSERT INTO users(username,name,role,pw,active,created_at) VALUES (?,?,?,?,1,?)', [username, name, body.role, await hashPw(body.password), nowIso()]);
      await audit(user, 'create', 'user', r.lastId, username + ' as ' + body.role);
      return { id: r.lastId };
    } catch (e) { if (e.unique) throw new HttpError(409, 'That username is taken'); throw e; }
  });
  route('PATCH', '/users/:id', ['admin'], async ({ user, params, body }) => {
    const id = int(params.id, 'id', { min: 1 });
    const target = await one('SELECT * FROM users WHERE id = ?', [id]);
    if (!target) throw new HttpError(404, 'User not found');
    const sets = [], args = [];
    if (body.name !== undefined) { sets.push('name = ?'); args.push(str(body.name, 'name', { required: true, max: 80 })); }
    if (body.role !== undefined) { if (!ROLES.includes(body.role)) throw bad('role is invalid'); sets.push('role = ?'); args.push(body.role); }
    if (body.active !== undefined) { sets.push('active = ?'); args.push(body.active ? 1 : 0); }
    if (body.password !== undefined) { validatePassword(body.password); sets.push('pw = ?'); args.push(await hashPw(body.password)); }
    if (!sets.length) throw bad('Nothing to change');
    // never lock the clinic out: keep at least one active admin
    const demotes = (body.role !== undefined && body.role !== 'admin') || body.active === false || body.active === 0;
    if (target.role === 'admin' && target.active && demotes) {
      const r = await one("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1 AND id <> ?", [id]);
      if (r.n === 0) throw new HttpError(409, 'There must be at least one active admin');
    }
    await db.query('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?', [...args, id]);
    await audit(user, 'update', 'user', id, Object.keys(body).filter((k) => k !== 'password').join(',') + (body.password ? ',password' : ''));
    return { ok: true };
  });


  // ----- leads -----
  const LEAD_SQL = `SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id = l.owner_id`;
  const canEdit = (user, lead) => user.role === 'admin' || (user.role === 'agent' && (lead.owner_id === null || lead.owner_id === user.id));
  route('GET', '/agents', ALL, async () => ({ agents: (await db.query("SELECT id, name FROM users WHERE role IN ('admin','agent') AND active=1 ORDER BY name")).rows }));
  route('GET', '/leads', ALL, async ({ query }) => {
    const where = [], args = [];
    if (query.status) { if (!STATUSES.includes(query.status)) throw bad('status is invalid'); where.push('l.status = ?'); args.push(query.status); }
    if (query.owner === 'none') where.push('l.owner_id IS NULL');
    else if (query.owner) { where.push('l.owner_id = ?'); args.push(int(query.owner, 'owner', { min: 1 })); }
    const q = str(query.q || '', 'q', { max: 80 });
    if (q) { const like = '%' + q.replace(/[%_\\]/g, (c) => '\\' + c) + '%'; where.push("(l.name LIKE ? ESCAPE '\\' OR l.phone LIKE ? ESCAPE '\\' OR l.interest LIKE ? ESCAPE '\\')"); args.push(like, like, like); }
    const r = await db.query(LEAD_SQL + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY l.updated_at DESC LIMIT 300', args);
    return { leads: r.rows };
  });
  function leadFields(b) {
    return {
      name: str(b.name, 'name', { required: true, max: 100 }),
      phone: str(b.phone, 'phone', { max: 30 }).replace(/[\s-]/g, ''),
      source: str(b.source, 'source', { max: 60 }),
      interest: str(b.interest, 'interest', { max: 120 }),
      value: Math.round(Number(b.value || 0) * 100)
    };
  }
  function checkValue(v) { if (!Number.isFinite(v) || v < 0 || v > 1e10) throw bad('value is invalid'); }
  route('POST', '/leads', ['admin', 'agent'], async ({ user, body }) => {
    const f = leadFields(body); checkValue(f.value);
    const t = nowIso();
    try {
      const r = await db.query("INSERT INTO leads(name,phone,source,interest,value,status,lost_reason,owner_id,created_at,updated_at,created_by) VALUES (?,?,?,?,?,'new','',?,?,?,?)",
        [f.name, f.phone, f.source, f.interest, f.value, user.role === 'agent' ? user.id : null, t, t, user.id]);
      await audit(user, 'create', 'lead', r.lastId);
      return { id: r.lastId };
    } catch (e) { if (e.unique) throw new HttpError(409, 'A lead with this phone number already exists'); throw e; }
  });
  route('GET', '/leads/:id', ALL, async ({ params }) => {
    const id = int(params.id, 'id', { min: 1 });
    const lead = await one(LEAD_SQL + ' WHERE l.id = ?', [id]);
    if (!lead) throw new HttpError(404, 'Lead not found');
    const notes = (await db.query('SELECT n.*, u.name AS by_name FROM notes n LEFT JOIN users u ON u.id=n.user_id WHERE lead_id = ? ORDER BY n.id DESC LIMIT 100', [id])).rows;
    const tasks = (await db.query('SELECT t.*, u.name AS assignee_name FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id WHERE lead_id = ? ORDER BY t.done, t.due', [id])).rows;
    return { lead, notes, tasks };
  });
  route('PATCH', '/leads/:id', ['admin', 'agent'], async ({ user, params, body }) => {
    const id = int(params.id, 'id', { min: 1 });
    const lead = await one('SELECT * FROM leads WHERE id = ?', [id]);
    if (!lead) throw new HttpError(404, 'Lead not found');
    if (!canEdit(user, lead)) throw new HttpError(403, 'This lead belongs to someone else');
    const sets = [], args = [];
    if (body.owner_id !== undefined) {
      const o = body.owner_id === null || body.owner_id === '' ? null : int(body.owner_id, 'owner_id', { min: 1 });
      const claim = o === user.id && lead.owner_id === null;
      if (user.role !== 'admin' && !claim) throw new HttpError(403, 'Only an admin can reassign. You can claim an unassigned lead.');
      if (o !== null && !(await one("SELECT 1 AS x FROM users WHERE id = ? AND role IN ('admin','agent') AND active=1", [o]))) throw bad('Owner not found');
      sets.push('owner_id = ?'); args.push(o);
    }
    if (!canEdit(user, lead)) throw new HttpError(403, 'This lead belongs to someone else');
    if (body.name !== undefined || body.phone !== undefined || body.source !== undefined || body.interest !== undefined || body.value !== undefined) {
      const f = leadFields({ name: body.name ?? lead.name, phone: body.phone ?? lead.phone, source: body.source ?? lead.source, interest: body.interest ?? lead.interest, value: body.value ?? lead.value / 100 });
      checkValue(f.value);
      sets.push('name=?', 'phone=?', 'source=?', 'interest=?', 'value=?'); args.push(f.name, f.phone, f.source, f.interest, f.value);
    }
    if (body.status !== undefined) {
      if (!STATUSES.includes(body.status)) throw bad('status is invalid');
      const reason = str(body.lost_reason, 'lost_reason', { max: 200 });
      if (body.status === 'lost' && !reason) throw bad('Say why the lead was lost');
      sets.push('status = ?', 'lost_reason = ?'); args.push(body.status, body.status === 'lost' ? reason : '');
    }
    if (!sets.length) throw bad('Nothing to change');
    sets.push('updated_at = ?'); args.push(nowIso());
    try { await db.query('UPDATE leads SET ' + sets.join(', ') + ' WHERE id = ?', [...args, id]); }
    catch (e) { if (e.unique) throw new HttpError(409, 'A lead with this phone number already exists'); throw e; }
    await audit(user, 'update', 'lead', id, Object.keys(body).join(','));
    return { ok: true };
  });
  route('POST', '/leads/:id/notes', ['admin', 'agent'], async ({ user, params, body }) => {
    const id = int(params.id, 'id', { min: 1 });
    const lead = await one('SELECT * FROM leads WHERE id = ?', [id]);
    if (!lead) throw new HttpError(404, 'Lead not found');
    if (!canEdit(user, lead)) throw new HttpError(403, 'This lead belongs to someone else');
    const text = str(body.text, 'text', { required: true, max: 2000 });
    const r = await db.query('INSERT INTO notes(lead_id,user_id,text,created_at) VALUES (?,?,?,?)', [id, user.id, text, nowIso()]);
    await db.query('UPDATE leads SET updated_at = ? WHERE id = ?', [nowIso(), id]);
    return { id: r.lastId };
  });
  route('POST', '/leads/:id/tasks', ['admin', 'agent'], async ({ user, params, body }) => {
    const id = int(params.id, 'id', { min: 1 });
    const lead = await one('SELECT * FROM leads WHERE id = ?', [id]);
    if (!lead) throw new HttpError(404, 'Lead not found');
    if (!canEdit(user, lead)) throw new HttpError(403, 'This lead belongs to someone else');
    const title = str(body.title, 'title', { required: true, max: 160 });
    const due = date(body.due, 'due');
    const r = await db.query('INSERT INTO tasks(lead_id,title,due,done,assignee_id,created_at) VALUES (?,?,?,0,?,?)', [id, title, due, lead.owner_id || user.id, nowIso()]);
    await audit(user, 'create', 'task', r.lastId, due);
    return { id: r.lastId };
  });
  route('PATCH', '/tasks/:id', ['admin', 'agent'], async ({ user, params, body }) => {
    const id = int(params.id, 'id', { min: 1 });
    const t = await one('SELECT t.*, l.owner_id AS lead_owner FROM tasks t JOIN leads l ON l.id=t.lead_id WHERE t.id = ?', [id]);
    if (!t) throw new HttpError(404, 'Task not found');
    if (!canEdit(user, { owner_id: t.lead_owner })) throw new HttpError(403, 'This lead belongs to someone else');
    await db.query('UPDATE tasks SET done = ? WHERE id = ?', [body.done ? 1 : 0, id]);
    await audit(user, body.done ? 'complete' : 'reopen', 'task', id);
    return { ok: true };
  });
  route('GET', '/tasks', ALL, async ({ user, query }) => {
    const where = ['t.done = 0'], args = [];
    if (query.mine) { where.push('t.assignee_id = ?'); args.push(user.id); }
    const r = await db.query(`SELECT t.*, l.name AS lead_name, u.name AS assignee_name FROM tasks t JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assignee_id WHERE ${where.join(' AND ')} ORDER BY t.due LIMIT 200`, args);
    return { tasks: r.rows };
  });

  // ----- dashboard, audit, export -----
  route('GET', '/dashboard', ALL, async ({ user, query }) => {
    const today = date(query.today || new Date().toISOString().slice(0, 10), 'today');
    const by = Object.fromEntries((await db.query('SELECT status, COUNT(*) AS n, COALESCE(SUM(value),0) AS v FROM leads GROUP BY status')).rows.map((r) => [r.status, { n: r.n, value: r.v }]));
    const overdue = (await one('SELECT COUNT(*) AS n FROM tasks WHERE done = 0 AND due < ?', [today])).n;
    const dueToday = (await one('SELECT COUNT(*) AS n FROM tasks WHERE done = 0 AND due = ?', [today])).n;
    const unassigned = (await one("SELECT COUNT(*) AS n FROM leads WHERE owner_id IS NULL AND status NOT IN ('lost','visited')")).n;
    const decided = (by.visited ? by.visited.n : 0) + (by.lost ? by.lost.n : 0);
    return { by_status: by, overdue, due_today: dueToday, unassigned, win_rate: decided ? Math.round(((by.visited ? by.visited.n : 0) / decided) * 100) : null, me: user.id };
  });
  route('GET', '/audit', ['admin'], async () => ({ audit: (await db.query('SELECT a.*, u.username FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 200')).rows }));
  const EXPORTS = {
    leads: { cols: ['id', 'name', 'phone', 'source', 'interest', 'value', 'status', 'lost_reason', 'owner_name', 'created_at', 'updated_at'], sql: LEAD_SQL + ' ORDER BY l.id', money: ['value'] },
    tasks: { cols: ['id', 'lead_name', 'title', 'due', 'done', 'assignee_name'], sql: 'SELECT t.id, l.name AS lead_name, t.title, t.due, t.done, u.name AS assignee_name FROM tasks t JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assignee_id ORDER BY t.id' },
    notes: { cols: ['id', 'lead_name', 'text', 'by_name', 'created_at'], sql: 'SELECT n.id, l.name AS lead_name, n.text, u.name AS by_name, n.created_at FROM notes n JOIN leads l ON l.id=n.lead_id LEFT JOIN users u ON u.id=n.user_id ORDER BY n.id' }
  };
  route('GET', '/export/:kind', ['admin', 'agent', 'viewer'], async ({ user, params }) => {
    const e = EXPORTS[params.kind];
    if (!e) throw new HttpError(404, 'Unknown export');
    if (params.kind === 'notes' && user.role === 'viewer') throw new HttpError(403, 'Your role cannot export notes');
    const rows = (await db.query(e.sql)).rows;
    if (e.money) rows.forEach((r) => e.money.forEach((k) => { r[k] = money(r[k]); }));
    await audit(user, 'export', params.kind, null, rows.length + ' rows');
    return { csv: toCsv(e.cols, rows), filename: 'clinic-crm-' + params.kind + '-' + new Date().toISOString().slice(0, 10) + '.csv' };
  });

  // ----- dispatcher -----
  async function handle({ method, path, query = {}, headers = {}, body }) {
    try {
      await init();
      path = path.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = r.re.exec(path);
        if (!m) continue;
        let user = null;
        if (r.roles) { user = await authenticate(headers); need(user, r.roles); }
        if (method !== 'GET' && (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body))) body = {};
        const out = await r.fn({ user, params: m.groups || {}, query, body: body || {} });
        if (out && out.csv !== undefined) return { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="' + out.filename + '"' }, text: out.csv };
        return { status: 200, json: out };
      }
      return { status: 404, json: { error: 'Not found' } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, json: { error: e.message } };
      console.error('server error', e && e.message);
      return { status: 500, json: { error: 'Server error' } };
    }
  }
  return { handle };
}

module.exports = { createApp, hashPw, checkPw, addMinutes, toCsv };
