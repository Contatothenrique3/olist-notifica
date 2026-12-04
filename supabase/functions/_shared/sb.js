// Acesso ao Supabase via REST (PostgREST + Auth), sem dependências.
import { env } from './env.js';

function svcHeaders(extra = {}) {
  const k = env.supabaseSecretKey;
  // chave nova (sb_secret_) só é aceita no "apikey"; Authorization igual ao apikey é permitido
  return { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', ...extra };
}

async function rest(method, path, { body, prefer, headers } = {}) {
  const h = svcHeaders(headers);
  if (prefer) h.Prefer = prefer;
  const res = await fetch(`${env.supabaseUrl}/rest/v1/${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Supabase ${method} ${path.split('?')[0]}: ${res.status} ${txt.slice(0, 300)}`);
  }
  if (method === 'HEAD') return res;
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

const enc = encodeURIComponent;
export const inList = (vals) => `in.(${vals.map((v) => (typeof v === 'number' ? v : `"${String(v).replace(/"/g, '')}"`)).join(',')})`;

export const db = {
  select: (table, query = '') => rest('GET', `${table}?${query}`),
  insert: (table, rows) => rest('POST', table, { body: rows, prefer: 'return=minimal' }),
  upsert: (table, rows, onConflict) =>
    Array.isArray(rows) && rows.length === 0
      ? null
      : rest('POST', `${table}${onConflict ? `?on_conflict=${onConflict}` : ''}`, { body: rows, prefer: 'resolution=merge-duplicates,return=minimal' }),
  insertIgnore: (table, rows) => rest('POST', table, { body: rows, prefer: 'resolution=ignore-duplicates,return=minimal' }),
  update: (table, filter, patch) => rest('PATCH', `${table}?${filter}`, { body: patch, prefer: 'return=minimal' }),
  remove: (table, filter) => rest('DELETE', `${table}?${filter}`, { prefer: 'return=minimal' }),
  rpc: (fn, args = {}) => rest('POST', `rpc/${fn}`, { body: args }),
  async count(table, filter = '') {
    const res = await rest('HEAD', `${table}?select=*${filter ? `&${filter}` : ''}`, { prefer: 'count=exact' });
    const range = res.headers.get('content-range') || '*/0';
    return Number(range.split('/')[1]) || 0;
  },
};

// ---- estado privado (tokens, chaves, cursores) em private_state
export async function getState(key, fallback = null) {
  const rows = await db.select('private_state', `key=eq.${enc(key)}&select=value`);
  return rows?.[0]?.value ?? fallback;
}
export const setState = (key, value) => db.upsert('private_state', [{ key, value, updated_at: new Date().toISOString() }]);
export const delState = (key) => db.remove('private_state', `key=eq.${enc(key)}`);

// ---- configuração do app guardada no banco (modo, endereço do app, segredos internos)
let cfgCache = null;
export async function appConfig() {
  if (cfgCache && Date.now() - cfgCache.at < 30_000) return cfgCache.value;
  const value = { mode: env.mode, public_url: '', ...(await getState('config', {})) };
  cfgCache = { at: Date.now(), value };
  return value;
}
export const randomHex = (n = 16) => [...globalThis.crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
/** Segredo interno guardado no banco (gerado na primeira vez). */
export async function internalSecret(name) {
  let v = await getState(name);
  if (!v) {
    await db.insertIgnore('private_state', [{ key: name, value: randomHex(18) }]);
    v = await getState(name);
  }
  return v;
}

// ---- autenticação do usuário do app (JWT do Supabase Auth)
export async function getUser(req) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const res = await fetch(`${env.supabaseUrl}/auth/v1/user`, {
    headers: { apikey: env.supabasePublicKey, Authorization: auth },
  });
  if (!res.ok) return null;
  const user = await res.json();
  const email = String(user?.email || '').toLowerCase();
  if (!email) return null;
  const allowed = await db.select('allowed_users', `email=eq.${enc(email)}&select=email`);
  return allowed.length ? { id: user.id, email } : null;
}

// ---- usuários (login por usuário + senha; e-mail interno nunca exibido)
export const USER_DOMAIN = 'notifica.local';
export const usernameToEmail = (u) => `${String(u).trim().toLowerCase()}@${USER_DOMAIN}`;
export const validUsername = (u) => /^[a-z0-9._-]{3,30}$/.test(String(u || '').trim().toLowerCase());

export async function createAppUser(username, password) {
  const email = usernameToEmail(username);
  if (!validUsername(username)) throw Object.assign(new Error('Usuário: 3 a 30 letras minúsculas, números, ponto, hífen ou _'), { status: 400 });
  if (String(password || '').length < 8) throw Object.assign(new Error('A senha precisa ter pelo menos 8 caracteres'), { status: 400 });
  const exists = await db.select('allowed_users', `email=eq.${enc(email)}&select=email`);
  if (exists.length) throw Object.assign(new Error('Esse usuário já existe'), { status: 409 });
  await db.insert('allowed_users', [{ email }]); // o gatilho no banco exige isso antes de criar a conta
  const res = await fetch(`${env.supabaseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: svcHeaders(),
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { username: username.trim().toLowerCase() } }),
  });
  if (!res.ok) {
    await db.remove('allowed_users', `email=eq.${enc(email)}`);
    const j = await res.json().catch(() => ({}));
    throw Object.assign(new Error(j.msg || j.message || j.error_description || `Erro ao criar usuário (${res.status})`), { status: 400 });
  }
  return { username: username.trim().toLowerCase() };
}
