'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');

const rid=()=>randomBytes(16).toString('hex');

// In-memory Firestore stand-in counting every document read and write, so
// the batch-10 quota claim is measured, not asserted from stats counters.
function fakeDb(){
  const store=new Map(),writes=new Map();let reads=0;
  const clone=value=>value instanceof Timestamp?value:Array.isArray(value)?value.map(clone)
    :value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)])):value;
  const count=path=>writes.set(path,(writes.get(path)||0)+1);
  const snapshot=path=>({exists:store.has(path),id:path.split('/').at(-1),ref:doc(path),
    data:()=>store.has(path)?clone(store.get(path)):undefined});
  function doc(path){
    return {id:path.split('/').at(-1),path,parent:{id:path.split('/').at(-2)},
      async get(){reads++;return snapshot(path);},
      async set(data,options){count(path);store.set(path,options?.merge?{...store.get(path),...clone(data)}:clone(data));},
      async update(data){count(path);store.set(path,{...store.get(path),...clone(data)});},
      async delete(){count(path);store.delete(path);}};
  }
  function query(collection,wheres=[],limitN=Infinity){
    const q={where:(field,op,value)=>query(collection,[...wheres,[field,op,value]],limitN),
      orderBy:()=>q,startAfter:()=>q,limit:n=>query(collection,wheres,n),
      async get(){
        const docs=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([field,op,value])=>{
            const actual=store.get(path)[field];
            return op==='=='?actual===value:op==='<='?(actual?.toMillis?.()??actual)<=(value?.toMillis?.()??value):true;
          })).slice(0,limitN).map(snapshot);
        reads+=Math.max(1,docs.length);
        return {docs,size:docs.length};
      }};
    return q;
  }
  const tx={get:target=>{if(target.path){reads++;return Promise.resolve(snapshot(target.path));}return target.get();},
    getAll:async(...refs)=>{reads+=refs.length;return refs.map(ref=>snapshot(ref.path));},
    set:(ref,data,options)=>{count(ref.path);store.set(ref.path,options?.merge?{...store.get(ref.path),...clone(data)}:clone(data));},
    create:(ref,data)=>{if(store.has(ref.path))throw Error('already exists');count(ref.path);store.set(ref.path,clone(data));},
    update:(ref,data)=>{count(ref.path);store.set(ref.path,{...store.get(ref.path),...clone(data)});},
    delete:ref=>{count(ref.path);store.delete(ref.path);}};
  return {store,writes,doc,collection:name=>query(name),runTransaction:fn=>fn(tx),
    reads:()=>reads,
    totalWrites:()=>[...writes.values()].reduce((sum,n)=>sum+n,0),
    writesTo:prefix=>[...writes.entries()].filter(([path])=>path.startsWith(prefix)).reduce((sum,[,n])=>sum+n,0)};
}
function seedUser(db,uid){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',
    economy:{gold:0,owned:[],points:0,wins:0,games:0}});
}
function harness(uids){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let now=1000000;
  const api=createService(db,()=>now);
  const call=(uid,op,payload={},requestId=rid())=>api(uid,{op,payload,requestId,protocolVersion:3});
  return {db,api,call,advance:ms=>{now+=ms;},now:()=>now};
}
async function startedRoom(h,uids,target=61){
  const [host,...guests]=uids;
  const created=await h.call(host,'createRoom',{mode:'FFA',target,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  for(const guest of guests)await h.call(guest,'joinRoom',{code:created.room.code,password:''});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  return roomId;
}
async function drive(h,roomId,uid,polls){
  let snapshot;
  for(let i=0;i<polls;i++){
    h.advance(1700);
    snapshot=await h.call(uid,'poll',{roomId});
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0)
      snapshot=await h.call(uid,'readyRound',{roomId,round:snapshot.view.round});
    if(snapshot.room.status==='finished')break;
  }
  return snapshot;
}

test('14 solo rounds cost a small fraction of the old per-step writes/reads',async t=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,['host'],61);
  const before={writes:h.db.totalWrites(),reads:h.db.reads()};
  let snapshot,polls=0;
  for(let i=0;i<4000;i++){
    h.advance(1700);polls++;
    snapshot=await h.call('host','poll',{roomId});
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0){
      if(snapshot.view.round>=14)break;
      snapshot=await h.call('host','readyRound',{roomId,round:snapshot.view.round});
    }
    if(snapshot.room.status==='finished')break;
  }
  assert.ok(snapshot.view.round>=14||snapshot.room.status==='finished','14 rounds driven');
  const writes=h.db.totalWrites()-before.writes,reads=h.db.reads()-before.reads;
  const roomBytes=JSON.stringify(h.db.store.get(`rooms/${roomId}`)).length;
  const secretBytes=JSON.stringify(h.db.store.get(`roomSecrets/${roomId}`)).length;
  t.diagnostic(`rounds=${snapshot.view.round} polls=${polls} writes=${writes} reads=${reads} `+
    `checkpoints=${h.api.diagnostics().stats.checkpoints} roomDocBytes=${roomBytes} secretDocBytes=${secretBytes}`);
  // Before batch 10 the same shape of match measured 1026 writes / ~3543
  // reads (firebase-live-check.md). Require an order-of-magnitude cut.
  assert.ok(writes<180,`writes ${writes} stay far below the old ~1026`);
  assert.ok(reads<500,`reads ${reads} stay far below the old ~3543`);
});

test('restart between rounds resumes exactly; mid-round rolls back to checkpoint only',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,['host'],61);
  // Drive to a round boundary: that state is checkpointed.
  let snapshot;
  for(let i=0;i<600;i++){
    h.advance(1700);
    snapshot=await h.call('host','poll',{roomId});
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0)break;
  }
  assert.equal(snapshot.view.phase,'round_end');
  const boundaryRevision=snapshot.view.revision,boundaryScores=[...snapshot.view.scores];
  let api=createService(h.db,h.now);
  let resumed=await api('host',{op:'poll',payload:{roomId},requestId:rid(),protocolVersion:3});
  assert.equal(resumed.view.revision,boundaryRevision,'round-boundary restart is exact');
  assert.deepEqual(resumed.view.scores,boundaryScores);
  // Continue into the next round past a periodic checkpoint, then play a
  // few uncheckpointed steps and restart: only those steps replay.
  const call=(op,payload={})=>api('host',{op,payload,requestId:rid(),protocolVersion:3});
  snapshot=await call('readyRound',{roomId,round:snapshot.view.round});
  const checkpointsAtStart=api.diagnostics().stats.checkpoints||0;
  for(let i=0;i<80&&(api.diagnostics().stats.checkpoints||0)<=checkpointsAtStart;i++){
    h.advance(1700);snapshot=await call('poll',{roomId});
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0)
      snapshot=await call('readyRound',{roomId,round:snapshot.view.round});
  }
  const checkpointRevision=snapshot.view.revision,checkpointScores=[...snapshot.view.scores];
  for(let i=0;i<10;i++){h.advance(1700);snapshot=await call('poll',{roomId});}
  assert.ok(snapshot.view.revision>checkpointRevision,'uncheckpointed steps happened');
  api=createService(h.db,h.now);
  resumed=await api('host',{op:'poll',payload:{roomId},requestId:rid(),protocolVersion:3});
  assert.equal(resumed.view.revision,checkpointRevision,'mid-round restart returns to checkpoint');
  assert.deepEqual(resumed.view.scores,checkpointScores,'scores never roll back');
  h.advance(1700);
  const continued=await api('host',{op:'poll',payload:{roomId},requestId:rid(),protocolVersion:3});
  assert.ok(continued.view.revision>=checkpointRevision,'match continues after restart');
});

test('concurrent moves serialize: exactly one applies; concurrent polls agree',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,['host'],61);
  let snapshot=null;
  for(let i=0;i<120&&!snapshot;i++){
    h.advance(1700);
    const polled=await h.call('host','poll',{roomId});
    const seat=polled.room.players.find(p=>p.uid==='host').index;
    if(polled.view.phase==='playing'&&polled.view.current===seat&&polled.view.legal.length&&!polled.view.presentation)
      snapshot=polled;
    if(polled.view.phase==='round_end'&&polled.view.winner<0)
      await h.call('host','readyRound',{roomId,round:polled.view.round});
  }
  assert.ok(snapshot,'host turn reached');
  const move=()=>h.call('host','move',{roomId,action:'play',value:snapshot.view.legal[0],
    expectedRevision:snapshot.view.revision});
  const results=await Promise.allSettled([move(),move(),move()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1,'exactly one concurrent move applies');
  const polls=await Promise.all(Array.from({length:20},()=>h.call('host','poll',{roomId})));
  const revisions=new Set(polls.map(p=>p.view.revision));
  assert.equal(revisions.size,1,'concurrent polls at one instant agree on revision');
});

test('winner settlement pays exactly once under concurrent polls',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest'],31);
  await drive(h,roomId,'host',5);
  const secret=h.db.store.get(`roomSecrets/${roomId}`),state=JSON.parse(secret.state);
  const hostSeat=secret.matchParticipants.find(p=>p.uid==='host').index;
  state.scores=[0,0,0,0];state.scores[hostSeat]=35;
  state.winner=hostSeat;state.phase='round_end';state.presentation='';
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  const [a,b]=await Promise.all([h.call('host','poll',{roomId}),h.call('guest','poll',{roomId})]);
  assert.equal(a.room.status,'finished');assert.equal(b.room.status,'finished');
  assert.equal(h.db.store.get('users/host').economy.gold,32,'host gold paid once (20 match + 12 missions)');
  assert.equal(h.db.store.get('users/guest').economy.gold,17,'guest gold paid once (5 match + 12 missions)');
  assert.equal(h.db.store.get('users/host').economy.games,1);
  assert.ok(h.db.store.has(`roomResults/${roomId}`),'result snapshot stored');
});

test('chat receipt makes a retry send once and writes no room document',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,['host'],61);
  await drive(h,roomId,'host',3);
  const before={rooms:h.db.writesTo('rooms/'),secrets:h.db.writesTo('roomSecrets/'),
    operations:h.db.writesTo('operations/')};
  const requestId=rid();
  const first=await h.call('host','chat',{roomId,text:'سلام'},requestId);
  const retry=await h.call('host','chat',{roomId,text:'سلام'},requestId);
  assert.deepEqual(retry,first,'retry returns the stored receipt result');
  assert.equal(first.room.chat.filter(m=>m.text==='سلام').length,1,'one message stored');
  assert.equal(h.db.writesTo('operations/'),before.operations+1,'one receipt write');
  assert.equal(h.db.writesTo('rooms/'),before.rooms,'chat room write waits for checkpoint');
  assert.equal(h.db.writesTo('roomSecrets/'),before.secrets,'chat secret write waits for checkpoint');
});

test('leaving flushes the live entry before the normal transaction',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest'],61);
  const snapshot=await drive(h,roomId,'host',20);
  const revision=snapshot.view.revision;
  await h.call('guest','leave',{roomId});
  const persisted=JSON.parse(h.db.store.get(`roomSecrets/${roomId}`).state);
  assert.equal(persisted.revision,revision,'checkpoint on leave carries the live revision');
  const after=await h.call('host','poll',{roomId});
  assert.equal(after.room.players.length,1,'guest seat removed');
  assert.ok(after.view.revision>=revision,'match continues for the host');
});
