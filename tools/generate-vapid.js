'use strict';
// Run once by the owner, on his own machine, never in CI or chat:
//   node tools/generate-vapid.js
// It prints a fresh VAPID pair. Put both values in the Render service
// environment (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY) and keep a private
// backup of the private key outside Git. Rotating the pair invalidates
// existing subscriptions, so generate once and keep it.
const {generateVapidKeys} = require('../push');
const keys = generateVapidKeys();
console.log('VAPID_PUBLIC_KEY=' + keys.publicKey);
console.log('VAPID_PRIVATE_KEY=' + keys.privateKey);
console.log('VAPID_SUBJECT=mailto:admin@tarneeb-web-ywzn.onrender.com');
