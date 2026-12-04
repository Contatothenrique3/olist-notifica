// Função "webhook": avisos da Olist (opcional). Só antecipa a verificação; a API é a fonte da verdade.
import { db, internalSecret } from './sb.js';
import { runCycle } from './monitor.js';
import { subpath } from './http.js';

export default async function handleWebhook(req) {
  const secret = subpath(req, 'webhook').replace(/^\//, '');
  if (req.method !== 'POST' || !secret || secret !== (await internalSecret('webhook_secret'))) return new Response('not found', { status: 404 });
  const raw = await req.text().catch(() => '');
  try {
    await db.insert('events', [{ kind: 'webhook', title: 'Webhook recebido', body: raw.slice(0, 500), data: {} }]).catch(() => {});
    await runCycle({ budgetMs: 20_000 });
  } catch (e) { console.error('[webhook]', e); }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
