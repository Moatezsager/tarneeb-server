'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const engine=require('../engine');
const {createService,advance,publicRoom}=require('../service');
const {createHttpServer}=require('../http');
const {createMaintenance}=require('../maintenance');

const rid=()=>randomBytes(16).toString('hex');

// Minimal in-memory Firestore stand-in: enough surface for service ops used
// here, with per-path write counting to prove quota behaviour.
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
  function query(collection,wheres=[],limitN=Infinity){
    const q={
      where:(field,op,value)=>query(collection,[...wheres,[field,op,value]],limitN),
      orderBy:()=>q,startAfter:()=>q,
      limit:n=>query(collection,wheres,n),
      async get(){
        const docs=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([field,op,value])=>{
            const actual=store.get(path)[field];
            return op==='=='?actual===value:op==='<='?(actual?.toMillis?.()??actual)<=(value?.toMillis?.()??value):true;
          }))
          .slice(0,limitN).map(snapshot);
        return {docs,size:docs.length};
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
  return {store,writes,doc,collection:name=>query(name),
    runTransaction:fn=>fn(tx),
    writesTo:prefix=>[...writes.entries()].filter(([path])=>path.startsWith(prefix)).reduce((sum,[,n])=>sum+n,0)};
}
function seedUser(db,uid){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],status:'online',
    economy:{gold:0,owned:[],points:0,wins:0,games:0}});
}

test('advance catches up on scheduled deadlines in one poll, bounded',()=>{
  const s=engine.start(['a','b','c','d'],61,1);
  const room={players:[],botSeats:[0,1,2,3]};
  s.phase='playing';s.current=0;s.lead=0;s.trick=[-1,-1,-1,-1];s.turnDueAt=1000;
  const revision=s.revision;
  // Four bot deadlines (1.6s each) have passed by t=7500.
  assert.equal(advance(s,room,7500),true);
  assert.ok(s.revision>=revision+3,`expected catch-up steps, revision ${revision} -> ${s.revision}`);
  assert.ok(s.turnDueAt>7500,'next deadline is scheduled ahead of now once caught up');
  // A deadline in the future still waits: normal connected rhythm unchanged.
  const before=s.revision;
  assert.equal(advance(s,room,s.turnDueAt-1),false);
  assert.equal(s.revision,before);
});

test('publicRoom counts humans only for full/joinable',()=>{
  const at=Timestamp.fromMillis(0);
  const base={status:'waiting',createdAt:at,updatedAt:at,expiresAt:at};
  const botsOnly=publicRoom({...base,players:[{uid:'h'}],botSeats:[1,2,3]});
  assert.equal(botsOnly.full,false);
  assert.equal(botsOnly.joinable,true);
  const fourHumans=publicRoom({...base,players:[1,2,3,4].map(uid=>({uid})),botSeats:[]});
  assert.equal(fourHumans.full,true);
  assert.equal(fourHumans.joinable,false);
});

test('presence is memory-only, touch is partial and rare, pruning still works',async()=>{
  const db=fakeDb();seedUser(db,'host');seedUser(db,'guest');
  let now=1000000;
  const api=createService(db,()=>now);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await call('guest','joinRoom',{code:created.room.code,password:''});
  const roomWrites=()=>db.writesTo('rooms/')+db.writesTo('roomSecrets/');
  const afterJoin=roomWrites(),revision=(await call('host','poll',{roomId})).room.revision;
  now+=31000;
  const polled=await call('host','poll',{roomId});
  assert.equal(roomWrites(),afterJoin,'presence poll after 31s writes nothing');
  assert.equal(polled.room.revision,revision);
  assert.equal(polled.room.players.find(p=>p.uid==='host').status,'connected');
  // Guest silent for 46s: status flips to disconnected on host poll.
  now+=16000;
  const flipped=await call('host','poll',{roomId});
  assert.equal(flipped.room.players.find(p=>p.uid==='guest').status,'disconnected');
  // Guest returns: connected again.
  const back=await call('guest','poll',{roomId});
  assert.equal(back.room.players.find(p=>p.uid==='guest').status,'connected');
  // Touch: both keep polling for 2.5 minutes; the only writes in that span
  // is the partial touch write, and the room revision does not move.
  const beforeTouch=roomWrites(),revBeforeTouch=back.room.revision;
  let touched;
  for(let i=0;i<6;i++){
    now+=30000;
    touched=await call('host','poll',{roomId});
    await call('guest','poll',{roomId});
  }
  // Batch 5: the touch writes rooms only; the secret expiry is hours away
  // and is refreshed only when it nears lapsing.
  assert.equal(roomWrites(),beforeTouch+1,'exactly one partial touch write');
  assert.equal(touched.room.revision,revBeforeTouch);
  assert.equal(touched.room.players.length,2);
  // Waiting-seat pruning at 120s of silence still removes the guest.
  now+=121000;
  const pruned=await call('host','poll',{roomId});
  assert.ok(!pruned.room.players.some(p=>p.uid==='guest'),'silent waiting seat pruned');
});

test('receiptless operations repeat safely and write no receipt',async()=>{
  const db=fakeDb();seedUser(db,'host');
  let now=2000000;
  const api=createService(db,()=>now);
  const call=(uid,op,payload={},requestId=rid())=>api(uid,{op,payload,requestId,protocolVersion:3});
  const created=await call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  const receipts=()=>db.writesTo('operations/');
  const afterCreate=receipts();
  assert.equal(afterCreate,1,'createRoom keeps its receipt');
  const fillId=rid();
  await call('host','fillBots',{roomId},fillId);
  await call('host','fillBots',{roomId},fillId);
  assert.equal(receipts(),afterCreate,'fillBots writes no receipt and repeats safely');
  const joinId=rid();
  await call('host','joinRoom',{code:created.room.code,password:''},joinId);
  await call('host','joinRoom',{code:created.room.code,password:''},joinId);
  assert.equal(receipts(),afterCreate,'member joinRoom repeats safely without a receipt');
  // Move: guarded by expectedRevision, so a retry after a lost response
  // fails precondition instead of double-applying, and writes no receipt.
  await call('host','start',{roomId});
  let snapshot;
  for(let i=0;i<40;i++){
    now+=2000;
    snapshot=await call('host','poll',{roomId});
    const seat=snapshot.room.players.find(p=>p.uid==='host').index;
    if(snapshot.view.phase==='playing'&&snapshot.view.current===seat&&snapshot.view.legal.length)break;
    snapshot=null;
  }
  assert.ok(snapshot,'host turn reached');
  const moveId=rid(),move={roomId,action:'play',value:snapshot.view.legal[0],
    expectedRevision:snapshot.view.revision};
  const beforeMove=receipts();
  await call('host','move',move,moveId);
  await assert.rejects(call('host','move',move,moveId),e=>e.code==='failed-precondition');
  assert.equal(receipts(),beforeMove,'move writes no receipt');
  const leaveId=rid();
  assert.deepEqual(await call('host','leave',{roomId},leaveId),{status:'left'});
  assert.deepEqual(await call('host','leave',{roomId},leaveId),{status:'left'});
  assert.equal(receipts(),beforeMove,'leave repeats safely without a receipt');
});

test('room password minimum, per-room join cooldown, member bypass',async()=>{
  const db=fakeDb();seedUser(db,'host');seedUser(db,'guest');
  let now=3000000;
  const api=createService(db,()=>now);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  await assert.rejects(
    call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:'abc'}),
    e=>e.code==='invalid-argument');
  const created=await call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:'abcd'});
  for(let i=0;i<10;i++){
    await assert.rejects(call('guest','joinRoom',{code:created.room.code,password:'wrong'}),
      e=>e.code==='permission-denied');
  }
  await assert.rejects(call('guest','joinRoom',{code:created.room.code,password:'abcd'}),
    e=>e.code==='resource-exhausted','cooldown after 10 failures');
  // The host is already a member: rejoining bypasses the cooldown.
  const rejoined=await call('host','joinRoom',{code:created.room.code,password:'wrong'});
  assert.equal(rejoined.room._id,created.room._id);
  // After the cooldown the correct password works again.
  now+=31000;
  const joined=await call('guest','joinRoom',{code:created.room.code,password:'abcd'});
  assert.equal(joined.room.players.length,2);
});

test('unauthenticated flood cannot exhaust the authenticated budget or static files',async t=>{
  const auth={async verifyIdToken(token){if(token==='bad')throw Error('no');return {uid:token,auth_time:Date.now()/1000};},
    async createSessionCookie(){return 's';},async verifySessionCookie(){return {uid:'owner'};}};
  const execute=async uid=>({uid});execute.stats={};execute.diagnostics=()=>({});
  const server=createHttpServer({auth,execute,admin:async()=>({}),adminUids:new Set(['owner']),
    origin:'https://fixture.invalid',webApiKey:'k',projectId:'demo',preAuthLimit:3,authLimit:50});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const base=`http://127.0.0.1:${server.address().port}`;
  const post=(headers={})=>fetch(base+'/online',{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({data:{}})});
  for(let i=0;i<10;i++)assert.equal((await fetch(base+'/admin/app.js')).status,200);
  for(let i=0;i<10;i++)assert.equal((await fetch(base+'/admin/config')).status,200);
  assert.equal((await post()).status,401);
  assert.equal((await post({Authorization:'Bearer bad'})).status,401);
  assert.equal((await post()).status,401);
  assert.equal((await post()).status,429,'pre-auth budget exhausted');
  const ok=await post({Authorization:'Bearer player'});
  assert.equal(ok.status,200,'authenticated budget untouched by the flood');
  assert.equal((await fetch(base+'/admin')).status,200,'static files still served');
});

test('maintenance skips idle cycles and keeps playing rooms for 20 minutes',async()=>{
  let collections=0;
  const emptyQuery=()=>{const q={where:()=>q,orderBy:()=>q,limit:()=>q,
    get:async()=>({docs:[],size:0})};return q;};
  const db={collection:()=>{collections++;return emptyQuery();},
    runTransaction:async fn=>fn({get:async()=>({exists:false,data:()=>undefined})}),
    doc:path=>({path})};
  const idle=createMaintenance(db,{},undefined,()=>Date.now()-3600000);
  await idle.run();
  const afterFirst=collections;
  assert.ok(afterFirst>0,'first cycle after startup runs full');
  const skipped=await idle.run();
  assert.equal(collections,afterFirst,'idle cycle issues no queries');
  assert.equal(skipped.skippedIdleCycles,1);

  // A playing room silent for 10 minutes is kept; a waiting room silent for
  // 10 minutes is removed.
  for(const [status,expectKept] of [['playing',true],['waiting',false]]){
    const room={status,protocolVersion:3,memberUids:['a'],
      updatedAt:Timestamp.fromMillis(Date.now()-600000)};
    let deleted=false;
    const staleDoc={id:'v3_ABCDEF',ref:{path:'rooms/v3_ABCDEF',parent:{id:'rooms'}},
      data:()=>room};
    const db2={
      collection:name=>{
        const make=fields=>({where:field=>make([...fields,field]),orderBy:()=>make(fields),limit:()=>make(fields),
          get:async()=>({docs:name==='rooms'&&fields.includes('protocolVersion')?[staleDoc]:[],size:0})});
        return make([]);
      },
      doc:path=>({path,parent:{id:path.split('/')[0]}}),
      runTransaction:async fn=>fn({
        get:async target=>target.path==='rooms/v3_ABCDEF'
          ?{exists:true,data:()=>room,ref:target}
          :{docs:[],size:0},
        getAll:async()=>[],
        delete:()=>{deleted=true;},
      }),
    };
    const maintenance=createMaintenance(db2,{},undefined,()=>Date.now());
    await maintenance.run();
    assert.equal(deleted,!expectKept,`${status} room silent 10m kept=${expectKept}`);
  }
});
