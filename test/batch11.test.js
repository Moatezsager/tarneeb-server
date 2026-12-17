'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');
const {createQuota,wrapDb,pacificDay}=require('../quota');
const {createMaintenance}=require('../maintenance');
const {createHttpServer}=require('../http');

const rid=()=>randomBytes(16).toString('hex');
function fakeDb(){
  const store=new Map();let reads=0,writes=0;
  const clone=v=>v instanceof Timestamp?v:Array.isArray(v)?v.map(clone)
    :v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,clone(x)])):v;
  const snap=p=>({exists:store.has(p),id:p.split('/').at(-1),ref:doc(p),
    data:()=>store.has(p)?clone(store.get(p)):undefined});
  const db={store,failPaths:new Set(),failTx:null,
    reads:()=>reads,writes:()=>writes,
    doc:path=>doc(path),collection:name=>query(name),
    runTransaction:async fn=>{if(db.failTx)throw db.failTx;return fn(tx);},
    batch(){const ops=[];return{set:(r,d)=>ops.push(['set',r,d]),update:(r,d)=>ops.push(['update',r,d]),
      delete:r=>ops.push(['delete',r]),async commit(){for(const[op,r,d]of ops)await doc(r.path)[op](d);}};}};
  function doc(path){
    return {id:path.split('/').at(-1),path,parent:{id:path.split('/').at(-2)},
      async get(){if(db.failPaths.has(path.split('/')[0]))throw Object.assign(Error('down'),{code:14});
        reads++;return snap(path);},
      async set(data,options){writes++;store.set(path,options?.merge?{...store.get(path),...clone(data)}:clone(data));},
      async update(data){writes++;store.set(path,{...store.get(path),...clone(data)});},
      async delete(){writes++;store.delete(path);},
      collection:name=>query(`${path}/${name}`)};
  }
  function query(collection,wheres=[],limitN=Infinity){
    const q={where:(f,o,v)=>query(collection,[...wheres,[f,o,v]],limitN),
      orderBy:()=>q,startAfter:()=>q,limit:n=>query(collection,wheres,n),
      doc:id=>doc(`${collection}/${id}`),
      async add(data){const ref=doc(`${collection}/${rid()}`);await ref.set(data);return ref;},
      async get(){
        if(db.failPaths.has(collection.split('/')[0]))throw Object.assign(Error('down'),{code:14});
        const docs=[...store.keys()]
          .filter(p=>p.startsWith(collection+'/')&&p.split('/').length===collection.split('/').length+1)
          .filter(p=>wheres.every(([f,o,v])=>o==='=='?store.get(p)[f]===v:true))
          .slice(0,limitN).map(snap);
        reads+=Math.max(1,docs.length);return {docs,size:docs.length};}};
    return q;
  }
  const tx={get:t=>{if(t.path){if(db.failPaths.has(t.path.split('/')[0]))
      return Promise.reject(Object.assign(Error('down'),{code:14}));reads++;return Promise.resolve(snap(t.path));}
      return t.get();},
    getAll:async(...refs)=>{reads+=refs.length;return refs.map(r=>snap(r.path));},
    set:(r,d,o)=>{writes++;store.set(r.path,o?.merge?{...store.get(r.path),...clone(d)}:clone(d));},
    create:(r,d)=>{writes++;store.set(r.path,clone(d));},
    update:(r,d)=>{writes++;store.set(r.path,{...store.get(r.path),...clone(d)});},
    delete:r=>{writes++;store.delete(r.path);}};
  return db;
}
function seedUser(db,uid){
  db.store.set(`users/${uid}`,{uid,name:'player-'+uid,age:25,gender:'male',country:'LY',
    avatar:'avatar_1',searchId:'LY-'+uid.toUpperCase(),contacts:[],status:'online',
    economy:{gold:0,owned:[],points:0,wins:0,games:0}});
}
function harness(uids,quotaLimits){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let now=Date.UTC(2026,11,17,12);
  const quota=createQuota({clock:()=>now,limits:quotaLimits});
  const api=createService(db,()=>now,undefined,{quota});
  const call=(uid,op,payload={},requestId=rid())=>api(uid,{op,payload,requestId,protocolVersion:3});
  return {db,api,call,quota,advance:ms=>{now+=ms;},now:()=>now};
}
async function startedRoom(h,uid){
  const created=await h.call(uid,'createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call(uid,'fillBots',{roomId:created.room._id});
  await h.call(uid,'start',{roomId:created.room._id});
  return created.room._id;
}

test('quota counts wrapped reads/writes/deletes, levels, Pacific rollover, persistence',async()=>{
  let now=Date.UTC(2026,11,17,12);
  const quota=createQuota({clock:()=>now,limits:{reads:100,writes:100,deletes:100}});
  const raw=fakeDb(),db=wrapDb(raw,quota);
  await quota.attach(db);
  await db.doc('rooms/a').set({x:1});
  await db.doc('rooms/a').get();
  await db.collection('rooms').limit(10).get();
  await db.runTransaction(async tx=>{await tx.get(db.doc('rooms/a'));tx.delete(db.doc('rooms/a'));});
  const snap=quota.snapshot();
  assert.equal(snap.today.writes,1);assert.equal(snap.today.deletes,1);
  assert.ok(snap.today.reads>=4,'attach + doc + query + tx reads counted');
  assert.equal(snap.level,'normal');
  quota.seed({writes:84});assert.equal(quota.level(),'conserve');
  assert.equal(quota.checkpointMs(),180000);
  quota.seed({writes:10});assert.equal(quota.level(),'critical');
  assert.equal(quota.newRoomsAllowed(),false);
  await quota.persist(true);
  const restored=createQuota({clock:()=>now,limits:{reads:100,writes:100,deletes:100}});
  await restored.attach(wrapDb(raw,restored));
  assert.ok(restored.snapshot().today.writes>=95,'persisted estimate restored after restart');
  const dayBefore=pacificDay(now);
  now+=36*3600000;
  assert.notEqual(pacificDay(now),dayBefore);
  assert.equal(quota.snapshot().today.writes,0,'new Pacific day resets daily budget');
  assert.ok(quota.snapshot().thisMonth.writes>=95,'monthly total survives the day rollover');
});

test('critical quota blocks new rooms cheaply while live match continues',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,'host');
  h.advance(1700);
  const before=await h.call('host','poll',{roomId});
  assert.equal(before.room.status,'playing');
  h.quota.seed({writes:19000});
  assert.equal(h.quota.level(),'critical');
  const writesBefore=h.db.writes();
  await assert.rejects(h.call('guest','createRoom',
    {mode:'FFA',target:61,difficulty:1,isPublic:true,password:''}),
    e=>e.code==='quota-exhausted'&&/المباريات الجارية تكمل/.test(e.message));
  await assert.rejects(h.call('guest','quickMatch',{}),e=>e.code==='quota-exhausted');
  assert.equal(h.db.writes(),writesBefore,'admission rejection writes nothing');
  h.advance(1700);
  const after=await h.call('host','poll',{roomId});
  assert.equal(after.room.status,'playing','live match is never blocked by admission');
});

test('Firestore outage: live chat and poll continue from memory',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,'host');
  h.advance(1700);await h.call('host','poll',{roomId});
  h.db.failPaths.add('operations');h.db.failPaths.add('accountDeletions');
  const chat=await h.call('host','chat',{roomId,text:'سلام'});
  assert.equal(chat.room.chat.filter(m=>m.text==='سلام').length,1);
  h.advance(1700);
  const polled=await h.call('host','poll',{roomId});
  assert.equal(polled.room.status,'playing');
  assert.equal(h.quota.snapshot().newRoomsAllowed,false,'outage pauses new rooms');
});

test('quota failure during settlement keeps match in memory and pays once after',async()=>{
  const h=harness(['host','guest']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  await h.call('host','fillBots',{roomId});await h.call('host','start',{roomId});
  h.advance(1700);await h.call('host','poll',{roomId});
  const secret=h.db.store.get(`roomSecrets/${roomId}`),state=JSON.parse(secret.state);
  const hostSeat=secret.matchParticipants.find(p=>p.uid==='host').index;
  state.scores=[0,0,0,0];state.scores[hostSeat]=35;state.winner=hostSeat;
  state.phase='round_end';state.presentation='';secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  h.db.failTx=Object.assign(Error('quota'),{code:8});
  await assert.rejects(h.call('host','poll',{roomId}));
  assert.equal(h.quota.level(),'exhausted','real quota error flips the budget at once');
  h.db.failTx=null;
  const healed=await h.call('host','poll',{roomId});
  assert.equal(healed.room.status,'finished','settlement retries after quota returns');
  assert.equal(h.db.store.get('users/host').economy.gold,32,'gold paid exactly once (20 match + 12 missions)');
});

test('maintenance defers sweeps at conserve but still runs deletions query',async()=>{
  const db=fakeDb();let now=Date.UTC(2026,11,17,12);
  const quota=createQuota({clock:()=>now});
  quota.seed({writes:17000});
  assert.equal(quota.level(),'conserve');
  const wrapped=wrapDb(db,quota);
  const maintenance=createMaintenance(wrapped,{deleteUser:async()=>{}},()=>{},()=>now,undefined,quota);
  const readsBefore=db.reads();
  const state=await maintenance.run();
  assert.equal(state.sweepsDeferred,true);
  assert.ok(db.reads()-readsBefore<=2,'only the deletion-jobs query runs');
});

test('health is rich and secret-free; auth verifies counted once per token',async t=>{
  const quota=createQuota({});
  let verifies=0;
  const auth={verifyIdToken:async()=>{verifies++;return {uid:'owner',exp:Date.now()/1000+3600};}};
  const execute=async()=>({ok:true});
  execute.diagnostics=()=>({liveRooms:3,lastCheckpointAt:123});
  const server=createHttpServer({auth,execute,admin:async()=>({}),adminUids:new Set(['owner']),
    origin:'https://fixture.invalid',webOrigins:[],quota});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const base=`http://127.0.0.1:${server.address().port}`;
  const health=await (await fetch(base+'/health')).json();
  assert.equal(health.liveRooms,3);
  assert.equal(health.quota.level,'normal');
  assert.ok(health.memoryMB>0);
  for(let i=0;i<3;i++)
    await fetch(base+'/online',{method:'POST',headers:{'Content-Type':'application/json',
      Authorization:'Bearer token'},body:JSON.stringify({data:{op:'poll'}})});
  assert.equal(verifies,1,'token cache still verifies once');
  assert.equal(quota.snapshot().today.authVerifies,1);
});

test('flushLive checkpoints a dirty live room for deploy/restart',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,'host');
  let snapshot;
  for(let i=0;i<10;i++){h.advance(1700);snapshot=await h.call('host','poll',{roomId});}
  await h.api.flushLive();
  const persisted=JSON.parse(h.db.store.get(`roomSecrets/${roomId}`).state);
  assert.equal(persisted.revision,snapshot.view.revision,'flush carries the live revision');
  assert.ok(h.db.store.has('systemUsage/current'),'budget estimate persisted on shutdown');
});
