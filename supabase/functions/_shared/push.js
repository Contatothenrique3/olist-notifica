// Envio de push para todos os aparelhos cadastrados no Supabase.
import { env } from './env.js';
import { db, getState, inList } from './sb.js';
import { generateVapidKeys, sendNotification } from './webpush.js';

let cached = null;
/** Chaves VAPID: do ambiente, ou geradas uma vez e guardadas no Supabase. */
export async function vapidKeys() {
  if (env.vapidPublicKey && env.vapidPrivateKey) return { publicKey: env.vapidPublicKey, privateKey: env.vapidPrivateKey };
  if (cached) return cached;
  let keys = await getState('vapid');
  if (!keys) {
    // ignore-duplicates: se duas funções gerarem ao mesmo tempo, vale a primeira gravada
    await db.insertIgnore('private_state', [{ key: 'vapid', value: await generateVapidKeys() }]);
    keys = await getState('vapid');
  }
  return (cached = keys);
}

const hm = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: env.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
export function inQuietHours(settings, now = new Date()) {
  const a = settings?.quiet_start, b = settings?.quiet_end;
  if (!a || !b) return false;
  const t = hm(now);
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

/** Falhas do último envio (para diagnóstico no envio de teste). */
export let lastFailures = [];

/** Envia a todos; apaga assinaturas expiradas. Retorna quantos receberam. */
export async function pushToAll(notification, settings = null) {
  lastFailures = [];
  const subs = await db.select('push_subscriptions', 'select=endpoint,p256dh,auth');
  if (!subs.length) return 0;
  const vapid = { ...(await vapidKeys()), subject: env.vapidSubject };
  const payload = { ...notification, silent: Boolean(notification.silent || inQuietHours(settings)) };
  const gone = [];
  const results = await Promise.allSettled(
    subs.map(async (s) => {
      const r = await sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, vapid, { urgency: 'high' });
      if (r.gone) gone.push(s.endpoint);
      else if (!r.ok) {
        console.warn(`[push] ${r.status} ${String(r.text).slice(0, 200)}`);
        lastFailures.push({ endpoint: s.endpoint.slice(0, 40), status: r.status, motivo: String(r.text).slice(0, 160) });
      }
      return r.ok;
    })
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error('[push] erro ao enviar:', r.reason);
      lastFailures.push({ endpoint: subs[i].endpoint.slice(0, 40), motivo: String(r.reason?.message || r.reason).slice(0, 160) });
    }
  });
  if (gone.length) await db.remove('push_subscriptions', `endpoint=${encodeURIComponent(inList(gone))}`);
  return results.filter((r) => r.status === 'fulfilled' && r.value).length;
}
