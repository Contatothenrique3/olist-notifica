// Cliente da API do Olist ERP (antigo Tiny) v3 — OAuth2 com tokens guardados no Supabase.
import { env, functionsUrl } from './env.js';
import { getState, setState, delState, db, randomHex } from './sb.js';

export class NotConnectedError extends Error {
  constructor(msg = 'Olist não conectada') { super(msg); this.notConnected = true; }
}
export class OutOfTimeError extends Error {
  constructor() { super('tempo da execução esgotado'); this.outOfTime = true; }
}

export const redirectUri = () => functionsUrl('olist-callback');

export async function authorizeUrl() {
  const state = randomHex(16);
  await setState(`oauth:${state}`, { exp: Date.now() + 10 * 60_000 });
  const u = new URL(env.olist.authUrl);
  u.search = new URLSearchParams({ client_id: env.olist.clientId, redirect_uri: redirectUri(), scope: 'openid', response_type: 'code', state }).toString();
  return u.toString();
}

export async function consumeState(state) {
  if (!/^[a-f0-9]{32}$/.test(state || '')) return false;
  const v = await getState(`oauth:${state}`);
  await delState(`oauth:${state}`);
  return Boolean(v && v.exp > Date.now());
}

async function tokenRequest(params, previous) {
  const res = await fetch(env.olist.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.olist.clientId, client_secret: env.olist.clientSecret, ...params }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OAuth Olist ${res.status}: ${json.error_description || json.error || 'erro'}`);
  const now = Date.now();
  const tokens = {
    access_token: json.access_token,
    refresh_token: json.refresh_token || previous?.refresh_token,
    expires_at: now + (json.expires_in ?? 4 * 3600) * 1000,
    refresh_expires_at: now + (json.refresh_expires_in ?? 24 * 3600) * 1000,
  };
  await setState('olist_tokens', tokens);
  return tokens;
}

export async function exchangeCode(code) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  await db.update('status', 'id=eq.1', { olist_connected: true, last_error: null, updated_at: new Date().toISOString() });
  return t;
}

export async function disconnect() {
  await delState('olist_tokens');
  await db.update('status', 'id=eq.1', { olist_connected: false, updated_at: new Date().toISOString() });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cria um cliente para uma execução, que respeita o prazo (deadline) da função. */
export async function createLiveClient(deadline) {
  let tokens = await getState('olist_tokens');
  let nextAt = 0;

  async function token() {
    if (!tokens) throw new NotConnectedError();
    if (tokens.expires_at - Date.now() > 60_000) return tokens.access_token;
    try {
      tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, tokens);
    } catch (e) {
      await delState('olist_tokens');
      tokens = null;
      throw new NotConnectedError(e.message);
    }
    return tokens.access_token;
  }

  async function api(pathname, query = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = Math.max(0, nextAt - Date.now());
      if (Date.now() + wait + 4000 > deadline) throw new OutOfTimeError();
      if (wait) await sleep(wait);
      nextAt = Date.now() + env.olist.minGapMs;
      const u = new URL(env.olist.apiBase + pathname);
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
      const ctrl = AbortSignal.timeout(Math.max(1000, Math.min(10_000, deadline - Date.now() - 1500)));
      const res = await fetch(u, { headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json' }, signal: ctrl });
      if (res.status === 429) {
        const reset = Number(res.headers.get('x-ratelimit-reset')) || 30;
        nextAt = Date.now() + (reset + 1) * 1000;
        continue; // se não couber no prazo, OutOfTimeError na próxima volta
      }
      if (res.status === 401 && attempt === 0) { tokens.expires_at = 0; continue; }
      if (res.status >= 500 && attempt < 2) { nextAt = Date.now() + 1500; continue; }
      const remaining = Number(res.headers.get('x-ratelimit-remaining'));
      if (remaining >= 0 && remaining < 10) nextAt = Date.now() + 3000;
      const json = await res.json().catch(() => null);
      if (!res.ok) throw Object.assign(new Error(`Olist ${res.status} em ${pathname}: ${json?.mensagem || res.statusText}`), { status: res.status });
      return json;
    }
    throw new Error(`Olist: limite de requisições em ${pathname}`);
  }

  async function listPages(pathname, query, maxPages) {
    const items = [];
    for (let page = 0; page < maxPages; page++) {
      const r = await api(pathname, { ...query, limit: 100, offset: page * 100 });
      const got = r?.itens || [];
      items.push(...got);
      if (got.length < 100 || items.length >= (r?.paginacao?.total ?? 0)) return { items, complete: true };
    }
    return { items, complete: false };
  }

  return {
    isConnected: () => Boolean(tokens),
    listOrders: (since) => listPages('/pedidos', { dataInicial: since, orderBy: 'desc' }, 3).then((r) => r.items),
    getOrder: (id) => api(`/pedidos/${id}`),
    /** uma página do estoque completo (para a carga inicial) */
    stockPage: async (offset) => (await api('/estoque', { limit: 100, offset }))?.itens || [],
    /** produtos alterados desde a data (formato "YYYY-MM-DD HH:mm:ss", horário de Brasília) */
    stockChanged: (since) => listPages('/estoque', { dataAlteracao: since }, 10),
    getProduct: (id) => api(`/produtos/${id}`),
    save: async () => {},
  };
}
