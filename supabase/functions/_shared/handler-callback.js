// Função "olist-callback": retorno da autorização da Olist.
import { db, appConfig } from './sb.js';
import { consumeState, exchangeCode } from './olist.js';

export default async function handleCallback(req) {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const app = ((await appConfig()).public_url || '').replace(/\/$/, '');
  const back = (q) => new Response(null, { status: 302, headers: { Location: `${app}/?tab=ajustes&${q}` } });
  if (!code || !(await consumeState(state))) return back('olist=erro&msg=' + encodeURIComponent('Autorização inválida ou expirada. Tente de novo.'));
  try {
    await exchangeCode(code);
    await db.insert('events', [{ kind: 'system', title: 'Olist conectada', body: 'Monitorando vendas, pedidos e estoque.', data: {} }]);
    return back('olist=ok');
  } catch (e) {
    console.error(e);
    return back('olist=erro&msg=' + encodeURIComponent(e.message.slice(0, 200)));
  }
}
