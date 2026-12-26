'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {createPushSender, validateSubscription, encryptPayload, generateVapidKeys} = require('../push');

const b64u = b => Buffer.from(b).toString('base64url');
function receiver() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh, auth,
    subscription: {endpoint: 'https://push.example.test/send/abc',
      keys: {p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth)}},
  };
}
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
function expand(prk, info, len) {
  const out = []; let prev = Buffer.alloc(0);
  for (let c = 1; Buffer.concat(out).length < len; c++) {
    prev = hmac(prk, Buffer.concat([prev, info, Buffer.from([c])])); out.push(prev);
  }
  return Buffer.concat(out).subarray(0, len);
}
// Independent RFC 8291 receiver: decrypts what encryptPayload produced.
function decrypt(recv, body) {
  const salt = body.subarray(0, 16), idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const shared = recv.ecdh.computeSecret(asPublic);
  const ikm = expand(hmac(recv.auth, shared),
    Buffer.concat([Buffer.from('WebPush: info\0'), recv.ecdh.getPublicKey(), asPublic]), 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  assert.equal(plain.at(-1), 2, 'padding delimiter');
  return plain.subarray(0, -1);
}

test('payload decrypts with the receiver keys and carries no room code', () => {
  const recv = receiver();
  const payload = Buffer.from(JSON.stringify({title: 'طرنيب ليبيا', body: 'عندك دعوة غرفة جديدة'}));
  assert.deepEqual(decrypt(recv, encryptPayload(recv.subscription, payload)), payload);
});

test('subscription validation rejects junk and non-https endpoints', () => {
  const recv = receiver();
  assert.ok(validateSubscription(recv.subscription));
  assert.equal(validateSubscription({...recv.subscription, endpoint: 'http://push.example.test/x'}), null);
  assert.equal(validateSubscription({endpoint: 'https://push.example.test/x', keys: {p256dh: 'AA', auth: 'AA'}}), null);
  assert.equal(validateSubscription(null), null);
});

function fakeDb(subs) {
  const state = {doc: subs ? {subs} : null, reads: 0, writes: 0};
  const ref = {
    async get() { state.reads++; return {exists: !!state.doc, data: () => state.doc}; },
    async update(data) { state.writes++; state.doc = {...state.doc, ...data}; },
    async delete() { state.writes++; state.doc = null; },
  };
  return {state, doc: () => ref,
    async runTransaction(fn) {
      return fn({get: r => r.get(), update: (r, d) => r.update(d), delete: r => r.delete()});
    }};
}

test('disabled without a matching VAPID pair, and sends nothing', async () => {
  const keys = generateVapidKeys(), other = generateVapidKeys();
  const db = fakeDb([receiver().subscription]);
  let calls = 0;
  const sender = createPushSender({db, fetchImpl: async () => { calls++; return {status: 201}; },
    env: {VAPID_PUBLIC_KEY: other.publicKey, VAPID_PRIVATE_KEY: keys.privateKey}});
  assert.equal(sender.enabled, false);
  assert.deepEqual(await sender.notify('u1', 'invites'), {sent: 0, skipped: true});
  assert.equal(calls, 0);
});

test('invite push: one read, zero writes, vapid auth, throttled repeat', async () => {
  const keys = generateVapidKeys(), recv = receiver();
  const db = fakeDb([recv.subscription]);
  const seen = [];
  let now = 1000000;
  const sender = createPushSender({db, clock: () => now,
    env: {VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:a@b.test'},
    fetchImpl: async (url, init) => { seen.push({url, init}); return {status: 201}; }});
  assert.equal(sender.enabled, true);
  assert.deepEqual(await sender.notify('u1', 'invites'), {sent: 1, dead: 0});
  assert.equal(db.state.reads, 1);
  assert.equal(db.state.writes, 0);
  assert.match(seen[0].init.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  assert.equal(seen[0].init.headers.TTL, '600');
  const payload = JSON.parse(decrypt(recv, seen[0].init.body));
  assert.equal(payload.url, '/#open=invites');
  assert.ok(!JSON.stringify(payload).match(/[A-Z2-9]{6}/), 'no room code in payload');
  assert.deepEqual(await sender.notify('u1', 'invites'), {sent: 0, skipped: true}, 'cooldown');
  now += 61000;
  assert.equal((await sender.notify('u1', 'requests')).sent, 1);
  assert.equal((await sender.notify('u1', 'turn')).skipped, true, 'no turn push');
});

test('dead endpoint is cleaned once', async () => {
  const keys = generateVapidKeys(), recv = receiver();
  const db = fakeDb([recv.subscription]);
  const sender = createPushSender({db,
    env: {VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey},
    fetchImpl: async () => ({status: 410})});
  assert.deepEqual(await sender.notify('u1', 'requests'), {sent: 0, dead: 1});
  assert.equal(db.state.doc, null);
});
