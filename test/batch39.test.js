'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');
const {generateVapidKeys}=require('../push');
const crypto=require('node:crypto');
const {normalizeEconomy,historyView,HISTORY_MAX}=require('../account-data');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Batch 20 table stickers. Same in-memory Firestore stand-in as batch12, plus serialized transactions
// (modelling Firestore's conflict retry, which the claimDaily race relies
// on) and nested-field ordering for the leaderboard query.
function fakeDb(){
  const store=new Map(),writes=new Map();
  const clone=value=>{
    if(value instanceof Timestamp)return value;
    if(Array.isArray(value))return value.map(clone);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)]));
    return value;
  };
  const count=path=>writes.set(path,(writes.get(path)||0)+1);
  const snapshot=path=>({exists:store.has(path),id:path.split('/').at(-1),ref:doc(path),
    data:()=>store.has(path)?clone(store.get(path)):undefined});
  function doc(path){
    return {id:path.split('/').at(-1),path,parent:{id:path.split('/').at(-2)},
      async get(){return snapshot(path);},
      async set(data,options){count(path);store.set(path,options?.merge?{...store.get(path),...clone(data)}:clone(data));},
      async update(data){count(path);store.set(path,{...store.get(path),...clone(data)});},
      async delete(){count(path);store.delete(path);}};
  }
  let auto=0;
  const field=(data,name)=>name.split('.').reduce((value,key)=>value?.[key],data);
  function query(collection,wheres=[],order=null,limitN=Infinity){
    const q={
      where:(fieldName,op,value)=>query(collection,[...wheres,[fieldName,op,value]],order,limitN),
      orderBy:(fieldName,direction)=>query(collection,wheres,[fieldName,direction],limitN),
      startAfter:()=>q,
      limit:n=>query(collection,wheres,order,n),
      doc:id=>doc(`${collection}/${id||'auto'+(++auto)}`),
      async add(data){const ref=doc(`${collection}/auto${++auto}`);await ref.set(data);return ref;},
      async get(){
        let paths=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([fieldName,op,value])=>{
            const actual=field(store.get(path),fieldName);
            return op==='=='?actual===value:op==='array-contains'?Array.isArray(actual)&&actual.includes(value):true;
          }));
        if(order){
          const [fieldName,direction]=order,sign=direction==='desc'?-1:1;
          paths.sort((a,b)=>{
            const x=fieldName==='__name__'?a.split('/').at(-1):field(store.get(a),fieldName);
            const y=fieldName==='__name__'?b.split('/').at(-1):field(store.get(b),fieldName);
            return (x<y?-1:x>y?1:0)*sign;
          });
        }
        const docs=paths.slice(0,limitN).map(snapshot);
        return {docs,size:docs.length,empty:docs.length===0};
      }};
    return q;
  }
  const tx={
    get:target=>target.path?Promise.resolve(snapshot(target.path)):target.get(),
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path)),
    set:(ref,data,options)=>{count(ref.path);store.set(ref.path,options?.merge?{...store.get(ref.path),...clone(data)}:clone(data));},
    create:(ref,data)=>{if(store.has(ref.path))throw Error('already exists');count(ref.path);store.set(ref.path,clone(data));},
    update:(ref,data)=>{count(ref.path);store.set(ref.path,{...store.get(ref.path),...clone(data)});},
    delete:ref=>{count(ref.path);store.delete(ref.path);},
  };
  let chain=Promise.resolve();
  return {store,writes,doc,collection:name=>query(name),
    runTransaction:fn=>{const run=chain.then(()=>fn(tx));chain=run.catch(()=>{});return run;},
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path)),
    writesTo:prefix=>[...writes.entries()].filter(([path])=>path.startsWith(prefix)).reduce((sum,[,n])=>sum+n,0)};
}
function seedUser(db,uid,economy={}){
  db.store.set(`users/${uid}`,{uid,name:'لاعب '+uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',
    lastSeen:Timestamp.fromMillis(NOON),
    economy:{gold:0,owned:[],points:0,wins:0,games:0,...economy}});
}
function harness(uids,now=NOON,options={}){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let clock=now;
  const api=createService(db,()=>clock,undefined,options);
  const call=(uid,op,payload={},requestId=rid())=>api(uid,{op,payload,requestId,protocolVersion:3});
  return {db,api,call,advance:ms=>{clock+=ms;},setNow:value=>{clock=value;},now:()=>clock};
}
const economyOf=(h,uid)=>h.db.store.get(`users/${uid}`).economy;
const setEconomy=(h,uid,patch)=>Object.assign(h.db.store.get(`users/${uid}`).economy,patch);
const secretOf=(h,roomId)=>h.db.store.get(`roomSecrets/${roomId}`);
const roomOf=(h,roomId)=>h.db.store.get(`rooms/${roomId}`);
const seatOf=(h,roomId,uid)=>roomOf(h,roomId).players.find(p=>p.uid===uid).index;

async function startedRoom(h,uids,options={}){
  const [host,...guests]=uids;
  const created=await h.call(host,'createRoom',{mode:'FFA',target:options.target??31,
    difficulty:1,isPublic:true,password:'',...(options.pace?{pace:options.pace}:{})});
  const roomId=created.room._id;
  for(const guest of guests)await h.call(guest,'joinRoom',{code:created.room.code,password:''});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  return roomId;
}


// Batch 39 direct Web Push: invites + friend requests only.
function subscription(endpoint='https://push.example.test/send/1'){
  const ecdh=crypto.createECDH('prime256v1');ecdh.generateKeys();
  return {endpoint,keys:{p256dh:ecdh.getPublicKey().toString('base64url'),
    auth:crypto.randomBytes(16).toString('base64url')}};
}
function pushHarness(uids){
  const keys=generateVapidKeys(),sent=[];
  const h=harness(uids,NOON,{pushEnv:{VAPID_PUBLIC_KEY:keys.publicKey,
    VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:'mailto:a@b.test'}});
  return {h,keys,sent};
}

test('pushStatus honest when VAPID env is absent, subscribe refused',async()=>{
  const h=harness(['a']);
  assert.deepEqual(await h.call('a','pushStatus'),{enabled:false,publicKey:''});
  await assert.rejects(h.call('a','pushSubscribe',{subscription:subscription()}),
    /غير مفعّلة من الخادم/);
});

test('subscribe keeps at most 3, replaces renewed endpoint, unsubscribe cleans',async()=>{
  const {h,keys}=pushHarness(['a']);
  const status=await h.call('a','pushStatus');
  assert.equal(status.enabled,true);assert.equal(status.publicKey,keys.publicKey);
  for(let i=1;i<=4;i++)
    await h.call('a','pushSubscribe',{subscription:subscription(`https://push.example.test/send/${i}`)});
  let subs=h.db.store.get('pushSubscriptions/a').subs;
  assert.equal(subs.length,3);
  assert.equal(subs[0].endpoint,'https://push.example.test/send/4');
  const renewed=subscription('https://push.example.test/send/9');
  await h.call('a','pushSubscribe',{subscription:renewed,oldEndpoint:'https://push.example.test/send/4'});
  subs=h.db.store.get('pushSubscriptions/a').subs;
  assert.equal(subs.length,3);
  assert.ok(!subs.some(s=>s.endpoint.endsWith('/4')));
  for(const sub of [...subs])await h.call('a','pushUnsubscribe',{endpoint:sub.endpoint});
  assert.equal(h.db.store.has('pushSubscriptions/a'),false);
});

test('friend request and room invite push once; blocked sender pushes nothing',async()=>{
  const pushes=[];
  const fakeSender={enabled:true,publicKey:'pub',
    notify:async(uid,kind)=>{pushes.push([uid,kind]);return {sent:1};}};
  const h=harness(['a','b','c'],NOON,{pushSender:fakeSender});
  await h.call('a','requestFriend',{toUid:'b'});
  assert.deepEqual(pushes,[['b','requests']]);
  await h.call('a','requestFriend',{toUid:'b'}); // already pending: no new push
  assert.equal(pushes.length,1);
  // Friendship a<->b, then a waiting room invite.
  for(const [uid,other] of [['a','b'],['b','a']])
    h.db.store.get(`users/${uid}`).contacts=[{uid:other,name:other,avatar:'avatar_1'}];
  const created=await h.call('a','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  await h.call('a','invite',{roomId:created.room._id,toUid:'b'});
  assert.deepEqual(pushes.at(-1),['b','invites']);
  await h.call('a','invite',{roomId:created.room._id,toUid:'b'});
  assert.equal(pushes.length,2,'repeat invite does not re-push');
  // c blocks a: a's request is refused before creation, so no push.
  h.db.store.get('users/c').blocked=[{uid:'a',name:'a',avatar:'avatar_1',at:NOON}];
  await assert.rejects(h.call('a','requestFriend',{toUid:'c'}));
  assert.equal(pushes.length,2);
});
