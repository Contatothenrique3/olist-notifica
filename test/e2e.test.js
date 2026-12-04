// Teste ponta a ponta: funções reais da Netlify + Supabase simulado + "serviço de push"
// que descriptografa as mensagens como um navegador (RFC 8291).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startDev } from './dev-server.js';

const b64u = (b) => Buffer.from(b).toString('base64url');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const ua = crypto.createECDH('prime256v1');
ua.generateKeys();
const authSecret = crypto.randomBytes(16);

function decrypt(body) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const ikm = hmac(hmac(authSecret, ua.computeSecret(asPublic)), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const d = crypto.createDecipheriv('aes-128-gcm', hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16), hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12));
  d.setAuthTag(ct.subarray(-16));
  const pt = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  return JSON.parse(pt.subarray(0, -1).toString());
}

const received = [];
const pushSrv = http.createServer((req, res) => {
  const c = [];
  req.on('data', (x) => c.push(x));
  req.on('end', () => {
    try {
      assert.match(req.headers.authorization, /^vapid t=.+, k=.+$/);
      received.push(decrypt(Buffer.concat(c)));
      res.writeHead(201).end();
    } catch (e) { console.error('push inválido', e.message); res.writeHead(400).end(); }
  });
});
await new Promise((r) => pushSrv.listen(4998, '127.0.0.1', r));

const dev = await startDev({
  port: 8899, pollMs: 0,
  users: { 'intruso@notifica.local': 'senha123' }, // conta "pirata" fora da lista
  allowed: [],
});
const { fake, base } = dev;
const step = (m) => console.log(`✓ ${m}`);

async function login(email) {
  const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: fake.publicKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: email.startsWith('vendas') ? 'senha456' : 'senha123' }) });
  return (await r.json()).access_token;
}
const call = async (p, token, body) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const userRest = async (token, p, opts = {}) => {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${p}`, { method: opts.method || 'GET', headers: { apikey: fake.publicKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};

try {
  const cfg = (await call('/api/public-config')).json;
  assert.equal(Buffer.from(cfg.vapidPublicKey, 'base64url').length, 65);
  assert.equal(cfg.supabaseKey, fake.publicKey);
  assert.ok(!JSON.stringify(cfg).includes(fake.secretKey), 'chave secreta não vaza');
  step('config pública sem a chave secreta; VAPID gerada e guardada');

  assert.equal(cfg.setupOpen, true, 'primeiro acesso aberto');
  assert.equal((await call('/api/setup', null, { username: 'Do no', password: 'senha123' })).status, 400, 'usuário inválido');
  assert.equal((await call('/api/setup', null, { username: 'dono', password: 'curta' })).status, 400, 'senha curta');
  assert.equal((await call('/api/setup', null, { username: 'dono', password: 'senha123' })).status, 200);
  assert.equal((await call('/api/setup', null, { username: 'outro', password: 'senha123' })).status, 403, 'primeiro acesso fecha');
  assert.equal((await call('/api/public-config')).json.setupOpen, false);
  step('primeiro acesso: cria usuário e senha uma única vez');

  const dono = await login('dono@notifica.local');
  const intruso = await login('intruso@notifica.local');
  const novo = await call('/api/users', dono, { username: 'vendas', password: 'senha456' });
  assert.equal(novo.status, 200);
  assert.equal((await call('/api/users', dono, { username: 'vendas', password: 'senha456' })).status, 409);
  assert.deepEqual((await call('/api/users', dono)).json, ['dono', 'vendas']);
  step('dono adiciona outro usuário em Ajustes');
  assert.equal((await call('/api/info')).status, 401);
  assert.equal((await call('/api/info', intruso)).status, 401, 'e-mail fora da allowed_users');
  assert.equal((await call('/api/info', dono)).status, 200);
  step('login: só e-mails liberados acessam a API');

  assert.equal((await userRest(intruso, 'events?select=*')).json.length, 0);
  assert.equal((await userRest(dono, 'push_subscriptions?select=*')).status, 403);
  assert.equal((await userRest(dono, 'private_state?select=*')).status, 403);
  step('RLS: intruso não vê dados; tokens/assinaturas inacessíveis pelo navegador');

  const sub = { endpoint: 'https://push.example.com/abc', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(authSecret) } };
  assert.equal((await call('/api/subscribe', dono, { subscription: sub })).json.devices, 1);
  assert.equal((await call('/api/subscribe', dono, { subscription: { ...sub, endpoint: 'http://inseguro' } })).status, 400);
  // aponta a assinatura para o push falso local
  const row = fake.data.push_subscriptions.get(sub.endpoint);
  fake.data.push_subscriptions.delete(sub.endpoint);
  fake.data.push_subscriptions.set('http://127.0.0.1:4998/p', { ...row, endpoint: 'http://127.0.0.1:4998/p' });

  assert.equal((await call('/api/test-push', dono, {})).json.sent, 1);
  assert.equal(received.at(-1).kind, 'test');
  step('push de teste entregue e descriptografado');

  // 1ª rodada: carga inicial silenciosa
  let r = (await call('/api/check-now', dono, {})).json;
  assert.ok(!r.error, r.error);
  assert.equal(received.filter((p) => p.kind === 'sale').length, 0, 'carga inicial não notifica');
  assert.equal(fake.data.status.get(1).stock_seeded, true);
  assert.ok(fake.data.stock.size >= 8);
  step(`carga inicial: ${fake.data.stock.size} produtos, nenhuma notificação`);

  // trava: duas rodadas ao mesmo tempo → uma é pulada
  const [a, b] = await Promise.all([call('/api/check-now', dono, {}), call('/api/check-now', dono, {})]);
  assert.ok(a.json.skipped || b.json.skipped, 'uma das rodadas deve ser pulada');
  step('trava impede rodadas simultâneas');

  for (let i = 0; i < 8 && !received.some((p) => p.kind === 'sale'); i++) await dev.poll();
  const sale = received.find((p) => p.kind === 'sale');
  assert.ok(sale, 'notificação de venda');
  step(`venda notificada: "${sale.title}" — ${sale.body.replace(/\n/g, ' | ')}`);

  // pedidos: tabela preenchida, resumo de pendentes e alerta de prazo
  const orders = [...fake.data.orders.values()];
  assert.ok(orders.length >= 3, 'pedidos gravados');
  assert.ok(orders.every((o) => o.criado_em && o.data_limite), 'datas convertidas');
  assert.ok((await userRest(dono, 'orders?select=id&limit=5')).json.length > 0, 'dono lê pedidos');
  assert.equal((await userRest(intruso, 'orders?select=id')).json.length, 0, 'intruso não lê pedidos');
  const pendPush = received.find((p) => p.kind === 'pending');
  assert.ok(pendPush, 'resumo de pendentes');
  step(`lembrete de pendentes: "${pendPush.title}" — ${pendPush.body}`);
  const late = received.find((p) => p.kind === 'deadline');
  assert.ok(late, 'alerta de prazo de despacho');
  step(`alerta de prazo: "${late.title}"`);
  const nDeadline = received.filter((p) => p.kind === 'deadline').length;
  const nPending = received.filter((p) => p.kind === 'pending').length;
  await dev.poll();
  assert.equal(received.filter((p) => p.kind === 'deadline').length, nDeadline, 'prazo não repete');
  assert.equal(received.filter((p) => p.kind === 'pending').length, nPending, 'resumo respeita o intervalo');
  step('lembretes não se repetem antes do intervalo');

  // zera um produto na simulação → deve vir "Acabou o estoque"
  const mock = fake.data.private_state.get('mock');
  const prod = mock.value.produtos.find((p) => p.disponivel > 0);
  prod.disponivel = 0; prod.changedAt = Date.now() + 5000;
  await dev.poll();
  const outP = received.find((p) => p.kind === 'out' && p.body.includes(prod.nome));
  assert.ok(outP, 'push de estoque zerado');
  assert.ok(outP.body.includes(prod.nome));
  const ev = [...fake.data.events.values()].find((e) => e.kind === 'out');
  assert.ok(ev);
  step(`estoque zerado notificado: "${outP.title}" — ${outP.body.replace(/\n/g, ' | ')}`);

  // mesmo nível na próxima rodada → sem alerta repetido
  const before = received.filter((p) => p.kind === 'out').length;
  prod.changedAt = Date.now() + 5000;
  await dev.poll();
  assert.equal(received.filter((p) => p.kind === 'out').length, before, 'sem alerta repetido');
  step('sem alerta repetido para o mesmo produto');

  // configurações pelo app (RLS permite UPDATE só nas colunas de config)
  const upd = await userRest(dono, 'settings?id=eq.1', { method: 'PATCH', body: { low_stock_threshold: 50, use_product_minimum: false } });
  assert.equal(upd.status, 200);
  assert.equal((await userRest(dono, 'settings?id=eq.1', { method: 'PATCH', body: { id: 2 } })).status, 403);
  assert.equal((await userRest(intruso, 'settings?id=eq.1', { method: 'PATCH', body: { low_stock_threshold: 0 } })).json.length, 0);
  const pushesBefore = received.length;
  await dev.poll();
  const lows = [...fake.data.stock.values()].filter((s) => s.level === 'low' || s.level === 'out').length;
  assert.equal(lows, fake.data.stock.size, 'com limite 50 tudo fica baixo');
  assert.equal(received.slice(pushesBefore).filter((p) => p.kind === 'low').length, 0, 'mudança de config não dispara alertas');
  step('mudar o limite recalcula níveis em silêncio');

  // webhook
  const whUrl = (await call('/api/info', dono)).json.webhookUrl;
  assert.match(whUrl, /\/webhook\/[a-f0-9]{36}$/);
  assert.equal((await fetch(whUrl, { method: 'POST', body: '{"tipo":"estoque"}' })).status, 200);
  assert.equal((await fetch(`${base}/webhook/errado`, { method: 'POST' })).status, 404);
  const pre = await fetch(`${base}/api/info`, { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.equal((await fetch(`${base}/api/public-config`)).headers.get('access-control-allow-origin'), '*');
  step('CORS liberado para o app no GitHub Pages');
  step('webhook: 200 com segredo certo, 404 com errado');

  // renovação de assinatura pelo service worker
  const newSub = { endpoint: 'https://push.example.com/novo', keys: sub.keys };
  assert.equal((await call('/api/push/resubscribe', null, { oldEndpoint: 'https://desconhecido', subscription: newSub })).status, 403);
  assert.equal((await call('/api/push/resubscribe', null, { oldEndpoint: 'http://127.0.0.1:4998/p', subscription: newSub })).status, 200);
  assert.ok(fake.data.push_subscriptions.has(newSub.endpoint));
  step('renovação automática de assinatura');

  // assinatura expirada (410) é apagada
  fake.data.push_subscriptions.set('http://127.0.0.1:4998/gone', { endpoint: 'http://127.0.0.1:4998/gone', p256dh: 'x', auth: 'y', user_email: null, ua: '', created_at: '' });
  const goneSrv = http.createServer((q, s) => s.writeHead(410).end());
  await new Promise((rr) => goneSrv.listen(4997, '127.0.0.1', rr));
  fake.data.push_subscriptions.delete('http://127.0.0.1:4998/gone');
  fake.data.push_subscriptions.set('http://127.0.0.1:4997/gone', { endpoint: 'http://127.0.0.1:4997/gone', p256dh: sub.keys.p256dh, auth: sub.keys.auth, user_email: null, ua: '', created_at: '' });
  await call('/api/test-push', dono, {});
  assert.ok(!fake.data.push_subscriptions.has('http://127.0.0.1:4997/gone'));
  goneSrv.close();
  step('assinatura expirada (410) removida');

  const st = fake.data.status.get(1);
  assert.equal(st.olist_connected, true);
  assert.equal(st.last_error, null);
  console.log(`\nTUDO OK · ${fake.data.events.size} eventos · ${received.length} pushes recebidos`);
} finally {
  dev.close();
  pushSrv.close();
}
process.exit(0);
