// Web Push sem dependências, só com Web Crypto (funciona no Deno/Supabase e no Node 20+).
// VAPID (RFC 8292) + criptografia aes128gcm (RFC 8291).
const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();

export const b64u = {
  enc(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  },
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}
const jwkFromRaw = (pub, d) => ({
  kty: 'EC', crv: 'P-256', x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33, 65)), ...(d ? { d: b64u.enc(d) } : {}),
});

/** Gera um novo par de chaves VAPID (P-256) em base64url. */
export async function generateVapidKeys() {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  const jwk = await subtle.exportKey('jwk', kp.privateKey);
  return { publicKey: b64u.enc(pub), privateKey: jwk.d };
}

/** Cabeçalho Authorization VAPID para um endpoint. */
export async function vapidAuthHeader(endpoint, { publicKey, privateKey, subject }, expSeconds = 12 * 3600) {
  const pub = b64u.dec(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('Chave pública VAPID inválida');
  const key = await subtle.importKey('jwk', jwkFromRaw(pub, b64u.dec(privateKey)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + expSeconds, sub: subject })));
  const unsigned = `${header}.${claims}`;
  // Web Crypto já devolve a assinatura ECDSA no formato JWS (r||s, 64 bytes)
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${publicKey}`;
}

/**
 * Criptografa o payload (RFC 8291, aes128gcm, um registro).
 * `_testing` permite injetar a chave efêmera e o salt para validar com o vetor da RFC.
 */
export async function encryptPayload(subscription, payload, _testing = {}) {
  const uaPublic = b64u.dec(subscription.keys.p256dh);
  const authSecret = b64u.dec(subscription.keys.auth);
  if (uaPublic.length !== 65) throw new Error('p256dh inválido');
  if (authSecret.length < 16) throw new Error('auth inválido');

  let asPrivate, asPublic;
  if (_testing.asPrivateKey) {
    asPublic = b64u.dec(_testing.asPublicKey);
    asPrivate = await subtle.importKey('jwk', jwkFromRaw(asPublic, b64u.dec(_testing.asPrivateKey)), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } else {
    const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    asPrivate = kp.privateKey;
    asPublic = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  }
  const uaKey = await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPrivate, 256));
  const salt = _testing.salt ? b64u.dec(_testing.salt) : globalThis.crypto.getRandomValues(new Uint8Array(16));

  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, concat(te.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).subarray(0, 16);
  const nonce = (await hmac(prk, concat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).subarray(0, 12);

  const plaintext = concat(te.encode(payload), new Uint8Array([2])); // delimitador do último registro
  const rs = 4096;
  if (plaintext.length + 16 > rs) throw new Error('Payload grande demais para push (máx ~4 KB)');
  const aes = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plaintext)); // inclui a tag

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs);
  header[20] = asPublic.length;
  return concat(header, asPublic, body);
}

/** Envia uma notificação. gone=true: assinatura expirada (404/410), deve ser apagada. */
export async function sendNotification(subscription, payload, vapid, opts = {}) {
  const body = await encryptPayload(subscription, typeof payload === 'string' ? payload : JSON.stringify(payload));
  const headers = {
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 24 * 3600),
    Urgency: opts.urgency ?? 'high',
    Authorization: await vapidAuthHeader(subscription.endpoint, vapid),
  };
  if (opts.topic) headers.Topic = opts.topic;
  const res = await fetch(subscription.endpoint, { method: 'POST', headers, body });
  const text = res.ok ? '' : await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410, text };
}
