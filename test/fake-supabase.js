// Supabase simulado para testes locais: subconjunto do PostgREST + Auth,
// com as mesmas regras de acesso do schema.sql (RLS) e validação de colunas.
import http from 'node:http';
import crypto from 'node:crypto';

const TABLES = {
  allowed_users: { pk: 'email', cols: ['email'] },
  settings: { pk: 'id', cols: ['id', 'notify_sales', 'notify_cancel', 'notify_low_stock', 'notify_out_of_stock', 'use_product_minimum', 'low_stock_threshold', 'min_sale_value', 'quiet_start', 'quiet_end', 'notify_pending', 'pending_remind_hours', 'updated_at'] },
  status: { pk: 'id', cols: ['id', 'mode', 'olist_connected', 'stock_seeded', 'last_poll_at', 'last_error', 'stock_tracked', 'devices', 'updated_at'] },
  events: { pk: 'id', cols: ['id', 'kind', 'title', 'body', 'data', 'created_at'], defaults: () => ({ data: {}, created_at: new Date().toISOString() }), identity: true },
  stock: { pk: 'product_id', cols: ['product_id', 'sku', 'nome', 'disponivel', 'minimo', 'controlar', 'sob_encomenda', 'level', 'meta_at', 'updated_at'], defaults: () => ({ level: 'ok', disponivel: 0, updated_at: new Date().toISOString() }) },
  push_subscriptions: { pk: 'endpoint', cols: ['endpoint', 'p256dh', 'auth', 'user_email', 'ua', 'created_at'], defaults: () => ({ created_at: new Date().toISOString() }) },
  orders_seen: { pk: 'id', cols: ['id', 'situacao', 'seen_at'], defaults: () => ({ seen_at: new Date().toISOString() }) },
  orders: { pk: 'id', cols: ['id', 'numero', 'situacao', 'valor', 'canal', 'cliente', 'criado_em', 'data_limite', 'deadline_alerted', 'updated_at'], defaults: () => ({ deadline_alerted: false, updated_at: new Date().toISOString() }) },
  private_state: { pk: 'key', cols: ['key', 'value', 'updated_at'], defaults: () => ({ updated_at: new Date().toISOString() }) },
};
const USER_READ = ['settings', 'status', 'events', 'stock', 'orders'];
const SETTINGS_EDITABLE = ['notify_sales', 'notify_cancel', 'notify_low_stock', 'notify_out_of_stock', 'use_product_minimum', 'low_stock_threshold', 'min_sale_value', 'quiet_start', 'quiet_end', 'notify_pending', 'pending_remind_hours'];

export function createFakeSupabase({ publicKey = 'sb_publishable_teste', secretKey = 'sb_secret_teste', users = {}, allowed = [] } = {}) {
  const data = Object.fromEntries(Object.keys(TABLES).map((t) => [t, new Map()]));
  let seq = 0;
  const now = () => new Date().toISOString();
  data.settings.set(1, { id: 1, notify_sales: true, notify_cancel: true, notify_low_stock: true, notify_out_of_stock: true, use_product_minimum: true, low_stock_threshold: 5, min_sale_value: 0, quiet_start: '', quiet_end: '', notify_pending: true, pending_remind_hours: 3, updated_at: now() });
  data.status.set(1, { id: 1, mode: 'live', olist_connected: false, stock_seeded: false, last_poll_at: null, last_error: null, stock_tracked: 0, devices: 0, updated_at: now() });
  for (const e of allowed) data.allowed_users.set(e, { email: e });
  const tokens = new Map(); // access -> email
  const refresh = new Map();
  const log = [];

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const issue = (email) => {
    const access = `ut_${crypto.randomBytes(8).toString('hex')}`;
    const rt = `rt_${crypto.randomBytes(8).toString('hex')}`;
    tokens.set(access, email);
    refresh.set(rt, email);
    return { access_token: access, refresh_token: rt, expires_in: 3600, token_type: 'bearer', user: { id: crypto.createHash('md5').update(email).digest('hex'), email } };
  };

  function role(req) {
    const apikey = req.headers.apikey;
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (apikey === secretKey && (!auth || auth === secretKey)) return { role: 'service' };
    if (auth.startsWith('sb_') && auth !== apikey) return { error: 'chave sb_ no Authorization diferente do apikey' };
    if (apikey === publicKey && tokens.has(auth)) return { role: 'authenticated', email: tokens.get(auth) };
    if (apikey === publicKey || apikey === secretKey) return { role: 'anon' };
    return { error: 'apikey inválida' };
  }

  function parseVal(v, sample) {
    if (v === 'null') return null;
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (typeof sample === 'number' || (/^-?\d+(\.\d+)?$/.test(v) && sample === undefined)) return Number(v);
    return v.replace(/^"|"$/g, '');
  }
  function matches(row, filters) {
    return filters.every(([col, op, raw]) => {
      const v = row[col];
      if (op === 'is') return raw === 'null' ? v == null : String(v) === raw;
      if (op === 'in') {
        const list = raw.replace(/^\(|\)$/g, '').match(/"[^"]*"|[^,]+/g) || [];
        return list.map((x) => parseVal(x, v)).some((x) => x === v || String(x) === String(v));
      }
      const x = parseVal(raw, v);
      if (op === 'eq') return v === x || String(v) === String(x);
      if (v == null) return false;
      if (op === 'lt') return v < x; if (op === 'lte') return v <= x;
      if (op === 'gt') return v > x; if (op === 'gte') return v >= x;
      throw new Error(`operador não suportado: ${op}`);
    });
  }

  function handleRest(req, res, url, body, who) {
    const name = url.pathname.replace('/rest/v1/', '');
    if (name.startsWith('rpc/')) {
      if (who.role !== 'service') return send(res, 403, { code: '42501', message: 'permission denied for function' });
      const fn = name.slice(4);
      const key = `lock:${body.p_name}`;
      if (fn === 'try_lock') {
        const cur = data.private_state.get(key);
        if (cur && new Date(cur.value.until) > new Date()) return send(res, 200, false);
        data.private_state.set(key, { key, value: { until: new Date(Date.now() + body.p_seconds * 1000).toISOString() }, updated_at: now() });
        return send(res, 200, true);
      }
      if (fn === 'release_lock') { data.private_state.delete(key); return send(res, 200, null); }
      return send(res, 404, { message: 'função não existe' });
    }
    const T = TABLES[name];
    if (!T) return send(res, 404, { message: `tabela ${name} não existe` });
    const table = data[name];
    const method = req.method;

    // permissões (espelho do schema.sql)
    if (who.role === 'anon') return send(res, 401, { code: '42501', message: `permission denied for table ${name}` });
    if (who.role === 'authenticated') {
      const ok = (method === 'GET' || method === 'HEAD') ? USER_READ.includes(name) : method === 'PATCH' && name === 'settings';
      if (!ok) return send(res, 403, { code: '42501', message: `permission denied for table ${name}` });
      if (method === 'PATCH' && Object.keys(body).some((k) => !SETTINGS_EDITABLE.includes(k))) return send(res, 403, { code: '42501', message: 'permission denied (coluna)' });
    }
    const visible = who.role === 'service' || data.allowed_users.has(String(who.email).toLowerCase());

    const filters = [];
    let order = null, limit = Infinity, offset = 0, select = '*', onConflict = T.pk;
    for (const [k, v] of url.searchParams) {
      if (k === 'select') select = v;
      else if (k === 'order') order = v;
      else if (k === 'limit') limit = Number(v);
      else if (k === 'offset') offset = Number(v);
      else if (k === 'on_conflict') onConflict = v;
      else {
        if (!T.cols.includes(k)) return send(res, 400, { message: `coluna ${k} não existe em ${name}` });
        const i = v.indexOf('.');
        filters.push([k, v.slice(0, i), v.slice(i + 1)]);
      }
    }
    const prefer = req.headers.prefer || '';
    const rowsMatching = () => (visible ? [...table.values()].filter((r) => matches(r, filters)) : []);
    const project = (r) => (select === '*' ? r : Object.fromEntries(select.split(',').map((c) => [c, r[c]])));
    const checkCols = (obj) => Object.keys(obj).find((k) => !T.cols.includes(k));

    if (method === 'GET' || method === 'HEAD') {
      let rows = rowsMatching();
      if (order) {
        const specs = order.split(',').map((o) => o.split('.'));
        rows.sort((a, b) => {
          for (const [c, dir] of specs) {
            if (a[c] === b[c]) continue;
            const r = a[c] == null ? 1 : b[c] == null ? -1 : a[c] < b[c] ? -1 : 1;
            return dir === 'desc' ? -r : r;
          }
          return 0;
        });
      }
      const total = rows.length;
      rows = rows.slice(offset, offset + limit);
      if (method === 'HEAD') return send(res, 200, undefined, { 'Content-Range': `${total ? `0-${total - 1}` : '*'}/${total}` });
      return send(res, 200, rows.map(project));
    }

    if (method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      const keys = JSON.stringify(Object.keys(list[0] || {}).sort());
      if (list.some((r) => JSON.stringify(Object.keys(r).sort()) !== keys)) return send(res, 400, { code: 'PGRST102', message: 'All object keys must match' });
      const bad = list.map(checkCols).find(Boolean);
      if (bad) return send(res, 400, { message: `coluna ${bad} não existe em ${name}` });
      const out = [];
      for (const r of list) {
        let row = { ...(T.defaults?.() || {}), ...r };
        if (T.identity) { if ('id' in r) return send(res, 400, { message: 'id é identity' }); row.id = ++seq; }
        const key = row[onConflict];
        if (key === undefined || key === null) return send(res, 400, { message: `${onConflict} obrigatório` });
        const existing = table.get(key);
        if (existing) {
          if (prefer.includes('ignore-duplicates')) continue;
          if (!prefer.includes('merge-duplicates')) return send(res, 409, { code: '23505', message: 'duplicate key' });
          row = { ...existing, ...r };
        }
        table.set(key, row);
        out.push(row);
      }
      return prefer.includes('return=representation') ? send(res, 201, out) : send(res, 201);
    }

    if (method === 'PATCH') {
      const bad = checkCols(body);
      if (bad) return send(res, 400, { message: `coluna ${bad} não existe em ${name}` });
      const rows = rowsMatching();
      for (const r of rows) {
        Object.assign(r, body);
        if (name === 'settings') r.updated_at = now();
      }
      return prefer.includes('return=representation') ? send(res, 200, rows) : send(res, 204);
    }

    if (method === 'DELETE') {
      for (const r of rowsMatching()) table.delete(r[T.pk]);
      return send(res, 204);
    }
    return send(res, 405, { message: 'método' });
  }

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'apikey, authorization, content-type, prefer');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, HEAD, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range');
    if (req.method === 'OPTIONS') return send(res, 204);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; } catch { return send(res, 400, { message: 'json inválido' }); }
      log.push(`${req.method} ${url.pathname}${url.search}`);
      try {
        if (url.pathname === '/auth/v1/token') {
          if (req.headers.apikey !== publicKey) return send(res, 401, { message: 'apikey' });
          const grant = url.searchParams.get('grant_type');
          if (grant === 'password') {
            if (users[body.email] !== body.password) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
            return send(res, 200, issue(body.email));
          }
          if (grant === 'refresh_token' && refresh.has(body.refresh_token)) {
            const email = refresh.get(body.refresh_token);
            refresh.delete(body.refresh_token);
            return send(res, 200, issue(email));
          }
          return send(res, 400, { error: 'invalid_grant' });
        }
        if (url.pathname === '/auth/v1/user') {
          const t = (req.headers.authorization || '').replace(/^Bearer /, '');
          if (!tokens.has(t)) return send(res, 401, { message: 'invalid JWT' });
          const email = tokens.get(t);
          return send(res, 200, { id: 'u1', email });
        }
        if (url.pathname === '/auth/v1/logout') return send(res, 204);
        if (url.pathname === '/auth/v1/admin/users' && req.method === 'POST') {
          if (role(req).role !== 'service') return send(res, 401, { msg: 'admin exige chave secreta' });
          const email = String(body.email).toLowerCase();
          if (!data.allowed_users.has(email)) return send(res, 500, { msg: 'Database error creating new user' }); // gatilho only_allowed_signup
          if (users[email]) return send(res, 422, { msg: 'A user with this email address has already been registered' });
          users[email] = body.password;
          return send(res, 200, { id: crypto.randomUUID(), email });
        }
        if (url.pathname.startsWith('/rest/v1/')) {
          const who = role(req);
          if (who.error) return send(res, 401, { message: who.error });
          return handleRest(req, res, url, body, who);
        }
        send(res, 404, { message: 'não encontrado' });
      } catch (e) {
        console.error('[fake-supabase]', e);
        send(res, 500, { message: e.message });
      }
    });
  });

  return {
    data, log, publicKey, secretKey, tokens,
    listen: (port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`))),
    close: () => server.close(),
  };
}
