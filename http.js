'use strict';
const http=require('node:http');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {gzipSync}=require('node:zlib');
const {AppError}=require('./errors');
const {VERSION,UPGRADE_MESSAGE}=require('./service');
const statusCodes={'invalid-argument':400,'unauthenticated':401,'permission-denied':403,'not-found':404,'already-exists':409,'failed-precondition':409,'aborted':409,'upgrade-required':426,'resource-exhausted':429,'quota-exhausted':429,'unavailable':503};
async function body(req){
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw new AppError('invalid-argument','JSON مطلوب');
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>8192)throw new AppError('invalid-argument','الطلب أكبر من المسموح');chunks.push(chunk);}
  try{const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!value||typeof value!=='object'||Array.isArray(value))throw Error();return value;}catch{throw new AppError('invalid-argument','JSON غير صالح');}
}
function createHttpServer({auth,execute,admin,adminUids,origin,webApiKey,projectId,production=true,webOrigins=[],maintenance,notifications,quota,preAuthLimit=1500,authLimit=24000,tokenCacheMs=45000,tokenCacheMax=512}){
  const authDomain=projectId?`${projectId}.firebaseapp.com`:'';
  const start=Date.now(),metrics={requests:0,errors:0,inFlight:0,authShared:0,authCached:0,recentErrors:[]};let window=0,preAuthAttempts=0,authAttempts=0;
  // Separate budgets: an unauthenticated flood exhausts only the pre-auth
  // budget, never the authenticated players' budget. No per-IP limit: behind
  // Render's proxy the client IP cannot be proven from X-Forwarded-For here,
  // and trusting a spoofable header would be worse than none.
  function charge(bucket){
    const minute=Math.floor(Date.now()/60000);
    if(window!==minute){window=minute;preAuthAttempts=0;authAttempts=0;}
    if(bucket==='preAuth'){if(++preAuthAttempts>preAuthLimit)throw new AppError('resource-exhausted','طلبات كثيرة');}
    else if(++authAttempts>authLimit)throw new AppError('resource-exhausted','طلبات كثيرة');
  }
  const verifying=new Map();
  // Successful revocation-checked claims are cached 45s keyed by the token's
  // SHA-256 fingerprint, never the token itself: polling players stop paying
  // a network verify per request. Failures are never cached, entries never
  // outlive the token's own expiry, and the map is capped with expired-first
  // then oldest eviction. Admin disable/revoke/delete and self-deletion
  // invalidate a uid immediately via server.invalidateTokens, so the only
  // revocation lag left is an out-of-band Firebase console change (<=45s).
  const tokenCache=new Map(),cacheMax=Math.max(1,tokenCacheMax);
  async function verifyOnline(token){
    const key=createHash('sha256').update(token).digest('hex');
    const cached=tokenCache.get(key);
    if(cached&&cached.until>Date.now()){metrics.authCached++;return cached.claims;}
    if(cached)tokenCache.delete(key);
    if(verifying.has(key)){metrics.authShared++;return verifying.get(key);}
    quota?.add('authVerifies',1);
    const pending=auth.verifyIdToken(token,true).then(claims=>{
      const now=Date.now();
      if(tokenCache.size>=cacheMax)for(const [k,entry] of tokenCache)if(entry.until<=now)tokenCache.delete(k);
      while(tokenCache.size>=cacheMax)tokenCache.delete(tokenCache.keys().next().value);
      const until=Math.min(now+tokenCacheMs,Number.isFinite(claims.exp)?claims.exp*1000:Infinity);
      tokenCache.set(key,{claims,until});
      return claims;
    });
    verifying.set(key,pending);
    try{return await pending;}finally{verifying.delete(key);}
  }
  const files=new Map([['/admin',['index.html','text/html']],['/admin/app.js',['app.js','text/javascript']],['/admin/style.css',['style.css','text/css']]].map(([url,[file,type]])=>[url,{content:readFileSync(path.join(__dirname,'public',file)),type}]));
  function json(res,status,value){
    const body=Buffer.from(JSON.stringify(value));
    // Poll replies repeat every second per player; gzip roughly halves
    // them on the wire for negligible CPU at this size.
    if(body.length>512&&/\bgzip\b/.test(res.req?.headers['accept-encoding']||'')){
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Encoding':'gzip','Vary':'Accept-Encoding'});
      res.end(gzipSync(body));return;
    }
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(body);
  }
  async function adminSession(req){
    const cookie=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('tarneeb_admin='))?.slice(14);
    if(!cookie)throw new AppError('unauthenticated','سجل الدخول');
    quota?.add('authVerifies',1);let claims;try{claims=await auth.verifySessionCookie(cookie,true);}catch{throw new AppError('unauthenticated','انتهت جلسة الإدارة');}
    if(!adminUids.has(claims.uid))throw new AppError('permission-denied','غير مصرح لك بالإدارة');return claims;
  }
  const server=http.createServer({maxHeaderSize:16384},async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',`default-src 'none'; script-src 'self' https://www.gstatic.com/firebasejs/12.4.0/ https://apis.google.com; style-src 'self'; img-src 'self'; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com; frame-src ${authDomain?'https://'+authDomain:"'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if(production)res.setHeader('Strict-Transport-Security','max-age=31536000');
    let route;try{route=new URL(req.url,'http://localhost');}catch{json(res,400,{error:{status:'INVALID_ARGUMENT',message:'طلب غير صالح'}});return;}
    // Cron/Render health checks never authenticate, read Firestore, or keep a room alive.
    if(req.method==='GET'&&route.pathname==='/health'){
      const state=maintenance?.snapshot();
      const cleanup=state&&{lastRun:state.lastRun,state:state.running?'running':state.errors?'degraded':state.lastRun?'ok':'starting'};
      const diag=execute.diagnostics?.()||{},budget=quota?.snapshot();
      json(res,200,{status:budget&&budget.level==='exhausted'?'degraded':'ok',
        protocolVersion:VERSION,minProtocolVersion:VERSION,
        buildId:process.env.RENDER_GIT_COMMIT||'',cleanup,
        uptimeSeconds:Math.floor((Date.now()-start)/1000),
        memoryMB:Math.round(process.memoryUsage().rss/1048576),
        liveRooms:diag.liveRooms||0,inFlight:metrics.inFlight,
        lastCheckpointAt:diag.lastCheckpointAt||0,
        quota:budget?{level:budget.level,percent:budget.percent,
          newRoomsAllowed:budget.newRoomsAllowed}:undefined});
      return;
    }
    if(route.pathname==='/online'&&req.headers.origin){
      if(!webOrigins.includes(req.headers.origin)){json(res,403,{error:{status:'PERMISSION_DENIED',message:'نطاق اللعبة غير مسموح'}});return;}
      res.setHeader('Access-Control-Allow-Origin',req.headers.origin);res.setHeader('Vary','Origin');
      if(req.method==='OPTIONS'){
        const requested=(req.headers['access-control-request-headers']||'').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean);
        if(req.headers['access-control-request-method']!=='POST'||requested.some(x=>!['authorization','content-type'].includes(x))){json(res,403,{error:{status:'PERMISSION_DENIED'}});return;}
        res.setHeader('Access-Control-Allow-Methods','POST');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');res.setHeader('Access-Control-Max-Age','3600');res.writeHead(204);res.end();return;
      }
    }
    metrics.requests++;
    // Static admin files and config are memory buffers: they never consume
    // an attempts budget or a concurrency slot.
    if(req.method==='GET'&&files.has(route.pathname)){const file=files.get(route.pathname);res.writeHead(200,{'Content-Type':file.type+'; charset=utf-8'});res.end(file.content);return;}
    if(req.method==='GET'&&route.pathname==='/admin/config'){json(res,200,{apiKey:webApiKey,projectId,authDomain});return;}
    // Reserve concurrency for credentialed requests: slow unauthenticated
    // connections can hold at most 16 of 48 slots.
    const credentialed=/^Bearer /.test(req.headers.authorization||'')||(req.headers.cookie||'').includes('tarneeb_admin=');
    if(metrics.inFlight>=(credentialed?64:16)){json(res,503,{error:{status:'UNAVAILABLE',message:'الخادم مشغول؛ أعد المحاولة'}});return;}
    metrics.inFlight++;
    let holdingSlot=true;
    try{
      if(req.method==='POST'&&route.pathname.startsWith('/admin/')){
        if(req.headers.origin!==origin){charge('preAuth');throw new AppError('permission-denied','مصدر الطلب غير مسموح');}
      }
      if(req.method==='POST'&&route.pathname==='/admin/session'){
        charge('preAuth');
        const input=await body(req);if(typeof input.idToken!=='string'||input.idToken.length>7000)throw new AppError('invalid-argument','جلسة غير صالحة');
        quota?.add('authVerifies',1);let claims;try{claims=await auth.verifyIdToken(input.idToken,true);}catch{throw new AppError('unauthenticated','الدخول غير صالح');}
        if(!adminUids.has(claims.uid))throw new AppError('permission-denied','الحساب غير مسجل كمسؤول');
        if(!Number.isFinite(claims.auth_time)||Date.now()/1000-claims.auth_time>300)throw new AppError('unauthenticated','سجل الدخول مجددًا');
        const cookie=await auth.createSessionCookie(input.idToken,{expiresIn:8*3600000});
        res.setHeader('Set-Cookie',`tarneeb_admin=${cookie}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=28800${production?'; Secure':''}`);
        json(res,200,{result:{uid:claims.uid}});return;
      }
      if(req.method==='POST'&&route.pathname==='/admin/logout'){
        charge('preAuth');
        res.setHeader('Set-Cookie',`tarneeb_admin=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${production?'; Secure':''}`);json(res,200,{result:{signedOut:true}});return;
      }
      if(route.pathname.startsWith('/admin/api/')){
        let claims;try{claims=await adminSession(req);}catch(error){charge('preAuth');throw error;}
        charge('auth');
        const action=route.pathname.slice(11);
        if(req.method==='GET'&&action==='status'){json(res,200,{result:{uid:claims.uid,uptimeSeconds:Math.floor((Date.now()-start)/1000),memoryMB:Math.round(process.memoryUsage().rss/1048576),node:process.version,...metrics,usage:execute.stats,diagnostics:execute.diagnostics?.(),cleanup:maintenance?.snapshot()}});return;}
        if(req.method==='GET'&&['users','rooms','audit','reports'].includes(action)){json(res,200,{result:await admin(claims.uid,action,{cursor:route.searchParams.get('cursor')||''})});return;}
        if(req.method==='GET'&&action==='findUser'){json(res,200,{result:await admin(claims.uid,'findUser',{query:route.searchParams.get('q')||''})});return;}
        if(req.method==='POST'&&['userStatus','closeRoom','creditGold','deleteUser','revokeSessions','cleanup','resolveReport'].includes(action)){json(res,200,{result:await admin(claims.uid,action,await body(req))});return;}
        throw new AppError('not-found','مسار غير موجود');
      }
      if(req.method==='POST'&&route.pathname==='/online'){
        const token=/^Bearer ([^\s]{1,7000})$/.exec(req.headers.authorization||'')?.[1];if(!token){charge('preAuth');throw new AppError('unauthenticated','سجل الدخول');}
        const authStarted=performance.now();
        let claims;try{claims=await verifyOnline(token);}catch{charge('preAuth');throw new AppError('unauthenticated','الجلسة غير صالحة أو الحساب محظور');}
        charge('auth');
        const authMs=performance.now()-authStarted;
        const input=await body(req);if(Object.keys(input).length!==1||!input.data)throw new AppError('invalid-argument','طلب غير صالح');
        if(input.data.op==='listenNotifications'&&notifications){
          const cursor=input.data.payload?.cursor;
          if(input.data.protocolVersion!==VERSION)throw new AppError('upgrade-required',UPGRADE_MESSAGE);
          if(typeof cursor!=='string'||(cursor&&!/^[a-f0-9]{16}:\d{1,16}$/.test(cursor)))throw new AppError('invalid-argument','طلب تنبيهات غير صالح');
          const controller=new AbortController();
          res.once('close',()=>controller.abort());
          metrics.inFlight--;holdingSlot=false;
          const result=await notifications.wait(claims.uid,cursor,controller.signal);
          if(!controller.signal.aborted)json(res,200,{result});
          return;
        }
        const operationStarted=performance.now();
        const result=await execute(claims.uid,input.data);
        res.setHeader('Server-Timing',`auth;dur=${authMs.toFixed(1)}, operation;dur=${(performance.now()-operationStarted).toFixed(1)}`);
        res.setHeader('Access-Control-Expose-Headers','Server-Timing');
        json(res,200,{result});return;
      }
      charge('preAuth');
      throw new AppError('not-found','مسار غير موجود');
    }catch(err){
      metrics.errors++;const known=err instanceof AppError;
      // Never return SDK internals, credentials, hands or request bodies to the caller.
      const quotaError=!known&&(err.code===8||err.code==='RESOURCE_EXHAUSTED');
      const code=known?err.code:quotaError?'quota-exhausted':'unavailable';
      if(quotaError)res.setHeader('Retry-After','60');
      json(res,statusCodes[code]||503,{error:{status:code.replaceAll('-','_').toUpperCase(),code,message:known?err.message:quotaError?'بلغت قاعدة البيانات حد الاستخدام مؤقتًا؛ يمكنك اللعب دون اتصال':'الخدمة غير متاحة مؤقتًا؛ حاول مجددًا'}});
      quota?.noteError(err);
      metrics.recentErrors.push({at:Date.now(),code:String(code).slice(0,40),status:statusCodes[code]||503});
      if(metrics.recentErrors.length>20)metrics.recentErrors.shift();
      if(!known)console.error(JSON.stringify({event:'request_failed',code:String(err.code||'internal').slice(0,80)}));
    }finally{if(holdingSlot)metrics.inFlight--;}
  });
  server.requestTimeout=20000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  // Immediate token-cache invalidation for one uid (admin disable, session
  // revoke, account deletion); the next request re-verifies with revocation.
  server.invalidateTokens=uid=>{
    for(const [key,entry] of tokenCache)if(entry.claims.uid===uid)tokenCache.delete(key);
  };
  return server;
}
module.exports={createHttpServer};
