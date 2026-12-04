// Valida a criptografia com o vetor de teste do Apêndice A da RFC 8291 e a assinatura VAPID.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encryptPayload, vapidAuthHeader, generateVapidKeys, b64u } from '../supabase/functions/_shared/webpush.js';

const sub = {
  endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV',
  keys: {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  },
};
const out = await encryptPayload(sub, 'When I grow up, I want to be a watermelon', {
  asPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
});
const expected =
  'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';
assert.equal(b64u.enc(out), expected, 'payload criptografado difere do vetor da RFC 8291');
console.log('✓ criptografia aes128gcm (Web Crypto) confere com o vetor da RFC 8291');

const keys = await generateVapidKeys();
const h = await vapidAuthHeader(sub.endpoint, { ...keys, subject: 'mailto:teste@example.com' });
const m = h.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
assert.ok(m, 'formato do cabeçalho VAPID');
const pub = Buffer.from(b64u.dec(keys.publicKey));
const pubKey = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33)) } });
assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(b64u.dec(m[3]))), 'assinatura VAPID inválida');
assert.equal(JSON.parse(Buffer.from(b64u.dec(m[2])).toString()).aud, 'https://push.example.net');
console.log('✓ JWT VAPID assinado e verificável');
