'use strict';
// Direct Web Push (RFC 8030/8291/8292) for room invites and friend
// requests only. No dependency: Node crypto does ECDH, HKDF and ES256.
// The VAPID private key comes from the environment only; without it the
// sender is disabled and the game keeps working exactly as before.
const crypto = require('node:crypto');

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = value => Buffer.from(value, 'base64url');

function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey())};
}

function publicFromPrivate(privateKey) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(unb64u(privateKey));
  return b64u(ecdh.getPublicKey());
}

// A subscription is a capability: validate shape strictly before storing,
// and never log endpoint or keys.
function validateSubscription(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some(k => !['endpoint', 'expirationTime', 'keys'].includes(k))) return null;
  if (typeof value.endpoint !== 'string' || value.endpoint.length > 2048) return null;
  let url;
  try { url = new URL(value.endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const keys = value.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return null;
  if (Object.keys(keys).some(k => !['p256dh', 'auth'].includes(k))) return null;
  if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  const p256dh = unb64u(keys.p256dh), auth = unb64u(keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length < 16 || auth.length > 64) return null;
  if (b64u(p256dh) !== keys.p256dh || b64u(auth) !== keys.auth) return null;
  return {endpoint: value.endpoint, keys: {p256dh: keys.p256dh, auth: keys.auth}};
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
function hkdfExpand(prk, info, length) {
  const out = [];
  let previous = Buffer.alloc(0);
  for (let counter = 1; Buffer.concat(out).length < length; counter++) {
    previous = hmac(prk, Buffer.concat([previous, info, Buffer.from([counter])]));
    out.push(previous);
  }
  return Buffer.concat(out).subarray(0, length);
}

// RFC 8291 aes128gcm content encoding.
function encryptPayload(subscription, payload) {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const prk = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdfExpand(prk, keyInfo, 32);
  const prk2 = hmac(salt, ikm);
  const cek = hkdfExpand(prk2, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdfExpand(prk2, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(), cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ciphertext]);
}

function vapidJwt(endpoint, subject, privateKey, publicKey, now) {
  const header = b64u(JSON.stringify({typ: 'JWT', alg: 'ES256'}));
  const claims = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  }));
  const point = unb64u(publicKey);
  const key = crypto.createPrivateKey({format: 'jwk', key: {
    kty: 'EC', crv: 'P-256',
    x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33, 65)),
    d: privateKey,
  }});
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`),
    {key, dsaEncoding: 'ieee-p1363'});
  return `${header}.${claims}.${b64u(signature)}`;
}

const MESSAGES = {
  invites: {title: 'طرنيب ليبيا', body: 'عندك دعوة غرفة جديدة', tag: 'tarneeb-invite', url: '/#open=invites', ttl: 600},
  requests: {title: 'طرنيب ليبيا', body: 'عندك طلب صداقة جديد', tag: 'tarneeb-request', url: '/#open=requests', ttl: 86400},
};

function createPushSender(options = {}) {
  const env = options.env || process.env;
  const publicKey = (env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (env.VAPID_SUBJECT || 'mailto:admin@tarneeb-web-ywzn.onrender.com').trim();
  let enabled = false;
  try {
    enabled = !!publicKey && !!privateKey && publicFromPrivate(privateKey) === publicKey
      && /^(mailto:|https:\/\/)/.test(subject);
  } catch { enabled = false; }
  const fetchImpl = options.fetchImpl || fetch;
  const clock = options.clock || Date.now;
  const db = options.db;
  // Memory-only flood gate (single instance, like the other limiters):
  // one push per recipient+kind per minute, 30 per recipient per day.
  const gate = new Map();

  function allowed(uid, kind, now) {
    const day = new Date(now).toISOString().slice(0, 10);
    let entry = gate.get(uid);
    if (!entry || entry.day !== day) entry = {day, count: 0, last: {}};
    if (entry.count >= 30 || now - (entry.last[kind] || 0) < 60000) return false;
    entry.count++; entry.last[kind] = now;
    gate.delete(uid); gate.set(uid, entry);
    while (gate.size > 10000) gate.delete(gate.keys().next().value);
    return true;
  }

  async function sendOne(subscription, message, now) {
    const payload = Buffer.from(JSON.stringify({
      title: message.title, body: message.body, tag: message.tag, url: message.url,
    }));
    const response = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${vapidJwt(subscription.endpoint, subject, privateKey, publicKey, now)}, k=${publicKey}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(message.ttl),
        Urgency: 'high',
        Topic: message.tag,
      },
      body: encryptPayload(subscription, payload),
      signal: AbortSignal.timeout(5000),
    });
    return response.status;
  }

  // One Firestore read per event; zero writes on success. Dead endpoints
  // (404/410) are cleaned in one transaction, once.
  async function notify(uid, kind) {
    const message = MESSAGES[kind];
    if (!enabled || !message || !db) return {sent: 0, skipped: true};
    const now = clock();
    if (!allowed(uid, kind, now)) return {sent: 0, skipped: true};
    const ref = db.doc(`pushSubscriptions/${uid}`);
    const doc = await ref.get();
    const subs = (doc.data()?.subs || []).map(validateSubscription).filter(Boolean).slice(0, 3);
    if (!subs.length) return {sent: 0};
    const results = await Promise.allSettled(subs.map(sub => sendOne(sub, message, now)));
    const dead = new Set();
    let sent = 0;
    results.forEach((result, i) => {
      if (result.status === 'fulfilled' && result.value >= 200 && result.value < 300) sent++;
      else if (result.status === 'fulfilled' && [404, 410].includes(result.value)) dead.add(subs[i].endpoint);
    });
    if (dead.size) {
      await db.runTransaction(async tx => {
        const current = await tx.get(ref);
        const kept = (current.data()?.subs || []).filter(sub => !dead.has(sub.endpoint));
        if (kept.length) tx.update(ref, {subs: kept});
        else if (current.exists) tx.delete(ref);
      }).catch(() => {});
    }
    return {sent, dead: dead.size};
  }

  return {enabled, publicKey: enabled ? publicKey : '', notify};
}

module.exports = {createPushSender, validateSubscription, encryptPayload, generateVapidKeys, MESSAGES};
