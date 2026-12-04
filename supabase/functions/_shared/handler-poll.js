// Função "poll": chamada a cada 2 minutos pelo agendador do banco (pg_cron).
import { internalSecret } from './sb.js';
import { runCycle } from './monitor.js';

export default async function handlePoll(req) {
  if (req.headers.get('x-cron-secret') !== (await internalSecret('cron_secret'))) return new Response('forbidden', { status: 403 });
  const r = await runCycle({ budgetMs: 50_000 });
  console.log('[poll]', JSON.stringify(r));
  return new Response(JSON.stringify(r), { headers: { 'Content-Type': 'application/json' } });
}
