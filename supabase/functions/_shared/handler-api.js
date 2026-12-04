// Função "api": rotas usadas pelo app.
import { env, functionsUrl, missingConfig } from './env.js';
import { db, getUser, createAppUser, USER_DOMAIN, appConfig, internalSecret } from './sb.js';
import { vapidKeys, pushToAll, lastFailures } from './push.js';
import { authorizeUrl, disconnect, redirectUri } from './olist.js';
import { runCycle } from './monitor.js';
import { json, preflight, subpath } from './http.js';

const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 && s.keys?.p256dh && s.keys?.auth;
const subRow = (s, email, ua) => ({ endpoint: s.endpoint, p256dh: String(s.keys.p256dh), auth: String(s.keys.auth), user_email: email, ua: String(ua || '').slice(0, 200), created_at: new Date().toISOString() });

export default async function handleApi(req) {
  if (req.method === 'OPTIONS') return preflight();
  const route = subpath(req, 'api');
  const method = req.method;
  const body = method === 'POST' ? await req.json().catch(() => ({})) : {};

  try {
    // ---------------- sem login
    if (route === '/public-config' && method === 'GET') {
      const miss = missingConfig();
      if (miss.length) return json({ error: `Configuração incompleta: ${miss.join(', ')}` }, 500);
      const cfg = await appConfig();
      const setupOpen = (await db.count('allowed_users')) === 0;
      return json({ supabaseUrl: env.supabaseUrl, supabaseKey: env.supabasePublicKey, vapidPublicKey: (await vapidKeys()).publicKey, mode: cfg.mode, setupOpen, userDomain: USER_DOMAIN });
    }

    if (route === '/setup' && method === 'POST') {
      if ((await db.count('allowed_users')) > 0) return json({ error: 'O primeiro acesso já foi feito. Entre com seu usuário.' }, 403);
      try { return json({ ok: true, ...(await createAppUser(body.username, body.password)) }); }
      catch (e) { return json({ error: e.message }, e.status || 400); }
    }

    if (route === '/push/resubscribe' && method === 'POST') {
      const old = await db.select('push_subscriptions', `endpoint=eq.${encodeURIComponent(body.oldEndpoint || '')}&select=user_email`);
      if (!old.length || !validSub(body.subscription)) return json({ error: 'assinatura desconhecida' }, 403);
      await db.remove('push_subscriptions', `endpoint=eq.${encodeURIComponent(body.oldEndpoint)}`);
      await db.upsert('push_subscriptions', [subRow(body.subscription, old[0].user_email, 'renovada pelo service worker')]);
      return json({ ok: true });
    }

    // ---------------- com login
    const user = await getUser(req);
    if (!user) return json({ error: 'Não autorizado' }, 401);

    if (route === '/info' && method === 'GET') {
      return json({
        username: user.email.replace(`@${USER_DOMAIN}`, ''),
        oauthConfigured: Boolean(env.olist.clientId && env.olist.clientSecret),
        redirectUri: redirectUri(),
        webhookUrl: `${functionsUrl('webhook')}/${await internalSecret('webhook_secret')}`,
        devices: await db.count('push_subscriptions'),
      });
    }
    if (route === '/users' && method === 'GET') {
      const rows = await db.select('allowed_users', 'select=email&order=email.asc');
      return json(rows.map((r) => r.email.replace(`@${USER_DOMAIN}`, '')));
    }
    if (route === '/users' && method === 'POST') {
      try { return json({ ok: true, ...(await createAppUser(body.username, body.password)) }); }
      catch (e) { return json({ error: e.message }, e.status || 400); }
    }
    if (route === '/subscribe' && method === 'POST') {
      if (!validSub(body.subscription)) return json({ error: 'assinatura inválida' }, 400);
      await db.upsert('push_subscriptions', [subRow(body.subscription, user.email, body.ua || req.headers.get('user-agent'))]);
      const devices = await db.count('push_subscriptions');
      await db.update('status', 'id=eq.1', { devices });
      return json({ ok: true, devices });
    }
    if (route === '/unsubscribe' && method === 'POST') {
      await db.remove('push_subscriptions', `endpoint=eq.${encodeURIComponent(body.endpoint || '')}`);
      await db.update('status', 'id=eq.1', { devices: await db.count('push_subscriptions') });
      return json({ ok: true });
    }
    if (route === '/test-push' && method === 'POST') {
      const sent = await pushToAll({ kind: 'test', title: '🔔 Notificações ativas', body: 'Você vai receber vendas, pedidos pendentes e alertas de estoque aqui.', tag: 'teste', url: './' });
      return json({ sent, falhas: lastFailures, aparelhos: await db.count('push_subscriptions') });
    }
    if (route === '/check-now' && method === 'POST') return json(await runCycle({ budgetMs: 25_000 }));
    if (route === '/olist/connect' && method === 'POST') {
      if (!env.olist.clientId) return json({ error: 'Falta cadastrar OLIST_CLIENT_ID e OLIST_CLIENT_SECRET nos segredos das funções do Supabase.' }, 400);
      return json({ url: await authorizeUrl() });
    }
    if (route === '/olist/disconnect' && method === 'POST') { await disconnect(); return json({ ok: true }); }

    return json({ error: 'rota não encontrada' }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: 'erro interno' }, 500);
  }
}
