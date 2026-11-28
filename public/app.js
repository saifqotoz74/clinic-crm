'use strict';
(function () {
  // ---------- tiny helpers ----------
  const $app = document.getElementById('app');
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v === false || v === null || v === undefined) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) { if (kid === null || kid === undefined || kid === false) continue; el.append(kid.nodeType ? kid : document.createTextNode(String(kid))); }
    return el;
  }
  const money = (c) => (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const today = () => new Date().toLocaleDateString('en-CA');
  const STATUS = { scheduled: ['Booked', ''], checked_in: ['Checked in', 'warn'], done: ['Done', 'ok'], cancelled: ['Cancelled', 'bad'], no_show: ['No show', 'bad'] };
  const badge = (s) => h('span', { class: 'badge ' + (STATUS[s] ? STATUS[s][1] : '') }, STATUS[s] ? STATUS[s][0] : s);

  let session = null;
  try { session = JSON.parse(sessionStorage.getItem('clinic-crm-session') || 'null'); } catch { session = null; }
  const save = (s) => { session = s; if (s) sessionStorage.setItem('clinic-crm-session', JSON.stringify(s)); else sessionStorage.removeItem('clinic-crm-session'); };

  async function api(method, path, body, raw) {
    const res = await fetch('/api' + path, {
      method, headers: Object.assign({ 'content-type': 'application/json' }, session ? { authorization: 'Bearer ' + session.token } : {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (raw && res.ok) return res;
    let j = {};
    try { j = await res.json(); } catch { /* not json */ }
    if (res.status === 401 && session) { save(null); render(); throw new Error('Session ended. Please sign in again.'); }
    if (!res.ok) throw new Error(j.error || 'Request failed (' + res.status + ')');
    return j;
  }
  function toast(msg) { const t = h('div', { class: 'toast', role: 'status' }, msg); document.body.append(t); setTimeout(() => t.remove(), 2600); }

  function modal(title, body) {
    const dlg = h('dialog', {}, h('h1', {}, title), body);
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); dlg.showModal();
    return dlg;
  }
  function errBox() { return h('div', { class: 'err', role: 'alert', hidden: true }); }
  function showErr(box, e) { box.textContent = e.message || String(e); box.hidden = false; }
  // wrap a submit handler: disables the button, shows errors
  function form(fields, onSubmit, label, extra) {
    const err = errBox();
    const btn = h('button', { class: 'btn', type: 'submit' }, label);
    const f = h('form', { novalidate: true, onsubmit: async (e) => {
      e.preventDefault(); err.hidden = true; btn.disabled = true;
      try { await onSubmit(Object.fromEntries(new FormData(f).entries())); } catch (x) { showErr(err, x); } finally { btn.disabled = false; }
    } }, err, fields, h('div', { class: 'row' }, btn, extra));
    return f;
  }
  const field = (label, name, opts = {}) => {
    const id = 'f-' + name + Math.random().toString(36).slice(2, 6);
    let input;
    if (opts.options) input = h('select', { id, name }, opts.options.map(([v, t]) => h('option', { value: v, selected: String(opts.value) === String(v) }, t)));
    else if (opts.area) input = h('textarea', { id, name, maxlength: opts.max }, opts.value || '');
    else input = h('input', { id, name, type: opts.type || 'text', value: opts.value, autocomplete: opts.auto || 'off', inputmode: opts.mode, min: opts.min, step: opts.step, maxlength: opts.max, required: opts.required });
    return h('div', { class: 'field' }, h('label', { for: id }, label), input);
  };

  // ---------- auth screens ----------
  async function authScreen() {
    let needs = false;
    try { needs = (await api('GET', '/setup-status')).needs_setup; } catch (e) { $app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'err' }, e.message))); return; }
    const f = needs
      ? form([field('Your name', 'name', { required: true, auto: 'name' }), field('Username', 'username', { required: true, auto: 'username' }), field('Password (8+ characters)', 'password', { type: 'password', auto: 'new-password' })],
        async (v) => { save(await api('POST', '/setup', v)); render(); }, 'Create admin account')
      : form([field('Username', 'username', { required: true, auto: 'username' }), field('Password', 'password', { type: 'password', auto: 'current-password' })],
        async (v) => { save(await api('POST', '/login', v)); location.hash = '#/pipeline'; render(); }, 'Sign in');
    $app.replaceChildren(h('div', { class: 'auth' }, h('h1', {}, 'Clinic CRM'),
      h('div', { class: 'card' }, needs ? h('p', { class: 'note' }, 'First run. This account becomes the admin and can add agents and viewers.') : null, f)));
  }


  // ---------- shell ----------
  const NAV = [
    ['pipeline', 'Pipeline', ['admin', 'agent', 'viewer']],
    ['leads', 'Leads', ['admin', 'agent', 'viewer']],
    ['tasks', 'Tasks', ['admin', 'agent', 'viewer']],
    ['team', 'Team', ['admin']],
    ['account', 'Account', ['admin', 'agent', 'viewer']]
  ];
  function shell(active, content) {
    const u = session.user;
    const nav = h('nav', { class: 'nav', 'aria-label': 'Main' }, h('div', { class: 'brand' }, 'Clinic CRM'),
      NAV.filter((n) => n[2].includes(u.role)).map((n) => h('a', { href: '#/' + n[0], class: active === n[0] ? 'on' : '', 'aria-current': active === n[0] ? 'page' : false }, n[1])),
      h('div', { class: 'who' }, u.name, h('br'), u.role));
    $app.replaceChildren(h('div', { class: 'shell' }, nav, h('main', {}, content)));
  }
  const canWrite = () => session.user.role !== 'viewer';
  const ST = { new: ['New', ''], contacted: ['Contacted', 'warn'], booked: ['Booked', ''], visited: ['Visited', 'ok'], lost: ['Lost', 'bad'] };
  const stBadge = (s) => h('span', { class: 'badge ' + ST[s][1] }, ST[s][0]);
  const stat = (n, label) => h('div', { class: 'stat' }, h('b', {}, n), h('span', {}, label));
  const todayStr = () => new Date().toLocaleDateString('en-CA');

  async function viewPipeline() {
    const [d, l] = await Promise.all([api('GET', '/dashboard?today=' + todayStr()), api('GET', '/leads')]);
    const open = ['new', 'contacted', 'booked'].reduce((s, k) => s + (d.by_status[k] ? d.by_status[k].n : 0), 0);
    const pipeVal = ['new', 'contacted', 'booked'].reduce((s, k) => s + (d.by_status[k] ? d.by_status[k].value : 0), 0);
    const stats = h('div', { class: 'stats' }, stat(open, 'Open leads'), stat(money(pipeVal), 'Open value'), stat(d.overdue, 'Overdue tasks'), stat(d.win_rate === null ? '-' : d.win_rate + '%', 'Visited vs lost'), stat(d.unassigned, 'Unassigned'));
    const cols = ['new', 'contacted', 'booked', 'visited'].map((s) => {
      const items = l.leads.filter((x) => x.status === s);
      return h('div', { class: 'col' }, h('h2', {}, ST[s][0] + ' (' + items.length + ')'),
        items.length ? items.slice(0, 30).map((x) => h('a', { class: 'lead', href: '#/lead/' + x.id }, h('b', {}, x.name), h('span', { class: 'muted small' }, (x.interest || 'No interest set') + ' · ' + (x.owner_name || 'Unassigned')), x.value ? h('span', { class: 'num small' }, money(x.value)) : null)) : h('p', { class: 'muted small' }, 'Empty'));
    });
    shell('pipeline', [h('div', { class: 'row sp' }, h('h1', {}, 'Pipeline'), canWrite() ? h('button', { class: 'btn', onclick: () => leadDialog() }, 'New lead') : null), stats, h('div', { class: 'board' }, cols)]);
  }

  function leadDialog(x) {
    let dlg;
    const f = form([field('Name', 'name', { value: x && x.name, required: true, max: 100 }),
      h('div', { class: 'grid2' }, field('Phone', 'phone', { value: x && x.phone, type: 'tel', mode: 'tel', max: 30 }), field('Source', 'source', { value: x && x.source, max: 60 })),
      field('Interested in', 'interest', { value: x && x.interest, max: 120 }),
      field('Expected value', 'value', { type: 'number', mode: 'decimal', step: '0.01', min: 0, value: x ? (x.value / 100).toFixed(2) : '' })],
    async (v) => {
      const body = { name: v.name, phone: v.phone, source: v.source, interest: v.interest, value: Number(v.value || 0) };
      if (x) await api('PATCH', '/leads/' + x.id, body); else { const r = await api('POST', '/leads', body); location.hash = '#/lead/' + r.id; }
      dlg.close(); toast('Saved'); render();
    }, 'Save', h('button', { class: 'btn alt', type: 'button', onclick: () => dlg.close() }, 'Close'));
    dlg = modal(x ? 'Edit lead' : 'New lead', f);
  }

  async function viewLeads() {
    const [agents] = await Promise.all([api('GET', '/agents')]);
    const q = h('input', { type: 'search', placeholder: 'Search name, phone, interest', 'aria-label': 'Search', class: 'grow' });
    const st = h('select', { 'aria-label': 'Status' }, h('option', { value: '' }, 'All statuses'), Object.keys(ST).map((k) => h('option', { value: k }, ST[k][0])));
    const ow = h('select', { 'aria-label': 'Owner' }, h('option', { value: '' }, 'Any owner'), h('option', { value: 'none' }, 'Unassigned'), agents.agents.map((a) => h('option', { value: a.id }, a.name)));
    const list = h('div', { class: 'card' });
    async function load() {
      const p = new URLSearchParams(); if (q.value.trim()) p.set('q', q.value.trim()); if (st.value) p.set('status', st.value); if (ow.value) p.set('owner', ow.value);
      const r = await api('GET', '/leads?' + p);
      list.replaceChildren(...(r.leads.length ? r.leads.map((x) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('a', { class: 't', href: '#/lead/' + x.id }, x.name), h('div', { class: 'muted small' }, [x.phone, x.interest, x.owner_name || 'Unassigned'].filter(Boolean).join(' · '))), stBadge(x.status), h('div', { class: 'num' }, x.value ? money(x.value) : ''))) : [h('p', { class: 'muted' }, 'No leads match.')]));
    }
    let t; const go = () => { clearTimeout(t); t = setTimeout(() => load().catch((e) => toast(e.message)), 200); };
    q.addEventListener('input', go); st.addEventListener('change', go); ow.addEventListener('change', go);
    shell('leads', [h('div', { class: 'row sp' }, h('h1', {}, 'Leads'), canWrite() ? h('button', { class: 'btn', onclick: () => leadDialog() }, 'New lead') : null), h('div', { class: 'row', style: 'margin-bottom:12px' }, q, st, ow), list]);
    await load();
  }

  async function viewLead(id) {
    const u = session.user;
    const [r, ag] = await Promise.all([api('GET', '/leads/' + id), api('GET', '/agents')]);
    const x = r.lead;
    const mine = u.role === 'admin' || (u.role === 'agent' && (x.owner_id === null || x.owner_id === u.id));
    const setStatus = (status) => async () => {
      let body = { status };
      if (status === 'lost') { const why = prompt('Why was this lead lost?'); if (!why) return; body.lost_reason = why; }
      try { await api('PATCH', '/leads/' + id, body); render(); } catch (e) { toast(e.message); }
    };
    const owner = u.role === 'admin' ? h('select', { 'aria-label': 'Owner', onchange: async (e) => { try { await api('PATCH', '/leads/' + id, { owner_id: e.target.value || null }); toast('Owner changed'); render(); } catch (er) { toast(er.message); } } },
      h('option', { value: '' }, 'Unassigned'), ag.agents.map((a) => h('option', { value: a.id, selected: a.id === x.owner_id }, a.name)))
      : (x.owner_id === null && u.role === 'agent' ? h('button', { class: 'btn sm', onclick: async () => { try { await api('PATCH', '/leads/' + id, { owner_id: u.id }); render(); } catch (e) { toast(e.message); } } }, 'Claim this lead') : h('span', { class: 'muted' }, x.owner_name || 'Unassigned'));
    const info = h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('div', {}, h('h1', { style: 'margin-bottom:4px' }, x.name), h('div', { class: 'muted' }, [x.phone, x.source && 'via ' + x.source, x.interest].filter(Boolean).join(' · ') || 'No details')), stBadge(x.status)),
      x.value ? h('p', { class: 'num' }, 'Expected ' + money(x.value)) : null, x.status === 'lost' ? h('p', { class: 'muted' }, 'Lost: ' + x.lost_reason) : null,
      h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'muted small' }, 'Owner'), owner),
      mine ? h('div', { class: 'actions', style: 'margin-top:12px' }, Object.keys(ST).filter((s) => s !== x.status).map((s) => h('button', { class: 'btn sm ' + (s === 'lost' ? 'danger' : 'alt'), onclick: setStatus(s) }, 'Mark ' + ST[s][0].toLowerCase())), h('button', { class: 'btn sm', onclick: () => leadDialog(x) }, 'Edit')) : (u.role === 'agent' ? h('p', { class: 'muted small' }, 'Owned by ' + x.owner_name + '. Read only for you.') : null));
    const tasks = h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h2', { style: 'margin:0' }, 'Tasks'), mine ? h('button', { class: 'btn sm', onclick: () => taskDialog(id) }, 'Add task') : null),
      r.tasks.length ? r.tasks.map((t) => h('div', { class: 'item' }, mine ? h('input', { type: 'checkbox', checked: !!t.done, style: 'width:22px;min-height:22px', 'aria-label': 'Done', onchange: async (e) => { try { await api('PATCH', '/tasks/' + t.id, { done: e.target.checked }); render(); } catch (er) { toast(er.message); } } }) : null,
        h('div', { class: 'main' }, h('div', { class: 't', style: t.done ? 'text-decoration:line-through;color:var(--mute)' : '' }, t.title), h('div', { class: 'muted small' }, 'Due ' + t.due)), !t.done && t.due < todayStr() ? h('span', { class: 'badge bad' }, 'Overdue') : null)) : h('p', { class: 'muted' }, 'No tasks.'));
    const noteIn = h('textarea', { maxlength: 2000, 'aria-label': 'New note', placeholder: 'Add a note' });
    const notes = h('div', { class: 'card' }, h('h2', {}, 'Notes'),
      mine ? h('div', { style: 'margin-bottom:10px' }, noteIn, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'btn sm', onclick: async () => { try { await api('POST', '/leads/' + id + '/notes', { text: noteIn.value }); render(); } catch (e) { toast(e.message); } } }, 'Save note'))) : null,
      r.notes.length ? r.notes.map((n) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { style: 'white-space:pre-wrap' }, n.text), h('div', { class: 'muted small' }, (n.by_name || 'System') + ' · ' + n.created_at.slice(0, 16).replace('T', ' ') + ' UTC')))) : h('p', { class: 'muted' }, 'No notes yet.'));
    shell('leads', [h('p', {}, h('a', { href: '#/leads' }, 'All leads')), info, tasks, notes]);
  }
  function taskDialog(leadId) {
    let dlg;
    const f = form([field('Task', 'title', { required: true, max: 160 }), field('Due date', 'due', { type: 'date', value: todayStr() })],
      async (v) => { await api('POST', '/leads/' + leadId + '/tasks', { title: v.title, due: v.due }); dlg.close(); toast('Task added'); render(); }, 'Add', h('button', { class: 'btn alt', type: 'button', onclick: () => dlg.close() }, 'Close'));
    dlg = modal('New task', f);
  }

  async function viewTasks() {
    const r = await api('GET', '/tasks');
    const td = todayStr();
    const mineOnly = h('input', { type: 'checkbox', id: 'mine', style: 'width:auto;min-height:0' });
    const list = h('div', { class: 'card' });
    function draw() {
      const rows = r.tasks.filter((t) => !mineOnly.checked || t.assignee_id === session.user.id);
      list.replaceChildren(...(rows.length ? rows.map((t) => h('div', { class: 'item' }, h('div', { class: 'time' }, t.due.slice(5)), h('div', { class: 'main' }, h('a', { class: 't', href: '#/lead/' + t.lead_id }, t.title), h('div', { class: 'muted small' }, t.lead_name + ' · ' + (t.assignee_name || 'Unassigned'))), t.due < td ? h('span', { class: 'badge bad' }, 'Overdue') : t.due === td ? h('span', { class: 'badge warn' }, 'Today') : null)) : [h('p', { class: 'muted' }, 'Nothing open.')]));
    }
    mineOnly.addEventListener('change', draw); draw();
    shell('tasks', [h('h1', {}, 'Open tasks'), h('div', { class: 'row', style: 'margin-bottom:12px' }, mineOnly, h('label', { for: 'mine', style: 'margin:0' }, 'Only mine')), list]);
  }

  async function viewTeam() {
    const [u, a] = await Promise.all([api('GET', '/users'), api('GET', '/audit')]);
    const rows = u.users.map((x) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't' }, x.name), h('div', { class: 'muted small' }, x.username + ' · ' + x.role)), x.active ? null : h('span', { class: 'badge bad' }, 'Disabled'), h('div', { class: 'actions' }, h('button', { class: 'btn sm alt', onclick: () => userDialog(x) }, 'Edit'))));
    const log = h('div', { class: 'card' }, h('h2', {}, 'Recent activity'), a.audit.slice(0, 40).map((e) => h('div', { class: 'item small' }, h('div', { class: 'main' }, (e.username || 'system') + ' ' + e.action + ' ' + e.entity + (e.entity_id ? ' #' + e.entity_id : ''), e.detail ? h('span', { class: 'muted' }, ' · ' + e.detail) : null), h('div', { class: 'muted' }, e.ts.slice(0, 16).replace('T', ' ')))));
    shell('team', [h('div', { class: 'row sp' }, h('h1', {}, 'Team'), h('button', { class: 'btn', onclick: () => userDialog() }, 'Add user')), h('div', { class: 'card' }, rows), log]);
  }
  function userDialog(x) {
    let dlg;
    const f = form([field('Name', 'name', { value: x && x.name, required: true, max: 80 }), x ? null : field('Username', 'username', { required: true, max: 40 }),
      field('Role', 'role', { options: [['agent', 'Agent'], ['viewer', 'Viewer (read only)'], ['admin', 'Admin']], value: x ? x.role : 'agent' }),
      x ? field('Status', 'active', { options: [['1', 'Active'], ['0', 'Disabled']], value: x.active ? '1' : '0' }) : null,
      field(x ? 'New password (leave empty to keep)' : 'Password (8+ characters)', 'password', { type: 'password', auto: 'new-password' })],
    async (v) => {
      if (x) { const body = { name: v.name, role: v.role, active: v.active === '1' }; if (v.password) body.password = v.password; await api('PATCH', '/users/' + x.id, body); } else await api('POST', '/users', v);
      dlg.close(); toast('Saved'); render();
    }, 'Save', h('button', { class: 'btn alt', type: 'button', onclick: () => dlg.close() }, 'Close'));
    dlg = modal(x ? 'Edit user' : 'Add user', f);
  }

  function viewAccount() {
    const u = session.user;
    const pw = form([field('Current password', 'current_password', { type: 'password', auto: 'current-password' }), field('New password (8+ characters)', 'new_password', { type: 'password', auto: 'new-password' })],
      async (v) => { await api('POST', '/password', v); toast('Password changed'); pw.reset(); }, 'Change password');
    const dl = (kind) => h('button', { class: 'btn alt', onclick: async () => {
      try { const res = await api('GET', '/export/' + kind, undefined, true); const blob = await res.blob(); const a = h('a', { href: URL.createObjectURL(blob), download: 'clinic-crm-' + kind + '.csv' }); document.body.append(a); a.click(); a.remove(); } catch (e) { toast(e.message); }
    } }, kind[0].toUpperCase() + kind.slice(1));
    shell('account', [h('h1', {}, 'Account'), h('div', { class: 'card' }, h('p', {}, u.name + ' · ' + u.role + ' · ' + u.username)), h('div', { class: 'card' }, h('h2', {}, 'Change password'), pw),
      h('div', { class: 'card' }, h('h2', {}, 'Export CSV'), h('div', { class: 'row' }, dl('leads'), dl('tasks'), u.role !== 'viewer' ? dl('notes') : null)),
      h('button', { class: 'btn danger', onclick: () => { save(null); render(); } }, 'Sign out')]);
  }

  // ---------- router ----------
  let busy = 0;
  async function render() {
    const n = ++busy;
    document.querySelectorAll('dialog').forEach((d) => d.close());
    if (!session) return authScreen();
    const parts = (location.hash.replace(/^#\//, '') || 'pipeline').split('/');
    try {
      switch (parts[0]) {
        case 'leads': await viewLeads(); break;
        case 'lead': await viewLead(parts[1]); break;
        case 'tasks': await viewTasks(); break;
        case 'team': if (session.user.role !== 'admin') throw new Error('Not available for your role'); await viewTeam(); break;
        case 'account': viewAccount(); break;
        default: await viewPipeline();
      }
    } catch (e) {
      if (n !== busy || !session) return;
      shell('pipeline', [h('div', { class: 'err' }, e.message), h('a', { href: '#/pipeline' }, 'Back to pipeline')]);
    }
  }
  window.addEventListener('hashchange', render);
  render();
})();
