'use strict';
// A stray background rejection (maintenance, quota, notifications) must
// never kill the room server: on Render Free a dead process turns every
// wake-up into a 503 and room creation fails for everyone. Log and stay up.
process.on('unhandledRejection',error=>{
  console.error(JSON.stringify({event:'unhandled_rejection',code:String(error?.code||error?.message||'unknown').slice(0,80)}));
});
const {initializeApp,applicationDefault}=require('firebase-admin/app');
const {getAuth}=require('firebase-admin/auth');
const {getFirestore}=require('firebase-admin/firestore');
const {createService,VERSION}=require('./service');
const {createMaintenance,INTERVAL_MS}=require('./maintenance');
const {createAdmin}=require('./admin');
const {createHttpServer}=require('./http');
const {parseOrigin}=require('./config');
const {createNotifications}=require('./notifications');
const {createQuota,wrapDb}=require('./quota');
const projectId=process.env.FIREBASE_PROJECT_ID,databaseId=process.env.FIRESTORE_DATABASE_ID;
const production=process.env.NODE_ENV==='production';
const missing=['FIREBASE_PROJECT_ID','FIRESTORE_DATABASE_ID','PUBLIC_ORIGIN','FIREBASE_WEB_API_KEY'].filter(key=>!process.env[key]?.trim());
if(missing.length)throw Error('Missing environment variables: '+missing.join(', '));
const origin=parseOrigin(process.env.PUBLIC_ORIGIN,production);
const webOrigins=(process.env.WEB_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean).map(value=>parseOrigin(value,production));
if(production&&(process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST))throw Error('Emulators are forbidden in production');
const adminUids=new Set((process.env.ADMIN_UIDS||'').split(',').map(s=>s.trim()).filter(Boolean));
if(!adminUids.size)throw Error('ADMIN_UIDS must contain at least one Firebase Authentication UID');
initializeApp({credential:applicationDefault(),projectId});
const quota=createQuota({limits:{reads:process.env.QUOTA_DAILY_READS,
  writes:process.env.QUOTA_DAILY_WRITES,deletes:process.env.QUOTA_DAILY_DELETES}});
const db=wrapDb(getFirestore(databaseId),quota),auth=getAuth(),notifications=createNotifications();
void quota.attach(db);
// Token-cache invalidation lives on the HTTP server, created last; the
// closures below resolve it at call time (admin actions, self-deletion).
let server;
const invalidateTokens=uid=>server?.invalidateTokens(uid);
const execute=createService(db,Date.now,notifications,{adminUids,invalidateTokens,quota});
const maintenance=createMaintenance(db,auth,execute.invalidateRoom,execute.activityAt,invalidateTokens,quota);
server=createHttpServer({auth,execute,admin:createAdmin(db,auth,adminUids,maintenance,execute.invalidateRoom,invalidateTokens),adminUids,origin,webOrigins,projectId,webApiKey:process.env.FIREBASE_WEB_API_KEY,production,maintenance,notifications,quota});
const cleanup=setInterval(maintenance.run,INTERVAL_MS);
cleanup.unref();
server.listen(Number(process.env.PORT||10000),'0.0.0.0',()=>{
  console.log(`Tarneeb server listening; protocol ${VERSION}`);
  maintenance.request();
});
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{
  clearInterval(cleanup);notifications.close();
  // Checkpoint live rooms before exit: a Render redeploy mid-match then
  // resumes exactly instead of replaying up to a checkpoint window.
  server.close(async()=>{
    try{await Promise.race([execute.flushLive(),
      new Promise(resolve=>setTimeout(resolve,10000))]);}catch{}
    await db.terminate();process.exit(0);
  });
  setTimeout(()=>process.exit(1),15000).unref();
});
