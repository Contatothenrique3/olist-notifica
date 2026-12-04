// Função única "notifica": encaminha /api/*, /olist-callback, /webhook/<segredo> e /poll.
import handleApi from './handler-api.js';
import handleCallback from './handler-callback.js';
import handleWebhook from './handler-webhook.js';
import handlePoll from './handler-poll.js';
import { json, preflight } from './http.js';

export default function handleMain(req) {
  const p = new URL(req.url).pathname;
  if (/\/api(\/|$)/.test(p)) return handleApi(req);
  if (/\/olist-callback$/.test(p)) return handleCallback(req);
  if (/\/webhook\//.test(p)) return handleWebhook(req);
  if (/\/poll$/.test(p)) return handlePoll(req);
  if (req.method === 'OPTIONS') return preflight();
  return json({ ok: true, app: 'olist-notifica' });
}
