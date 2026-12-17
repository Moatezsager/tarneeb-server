'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');

const rid=()=>randomBytes(16).toString('hex');

// Same in-memory Firestore stand-in shape as batch1.test.js, with per-path
// write counting: these tests prove the batch-5 write reduction by counting
// actual document writes, not by trusting stats counters.
function fakeDb(){
  const store=new Map(),writes=new Map();
  const clone=value=>value instanceof Timestamp?value:Array.isArray(value)?value.map(clone)
    :value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)])):value;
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
    const q={where:(field,op,value)=>query(collection,[...wheres,[field,op,value]],limitN),
      orderBy:()=>q,startAfter:()=>q,limit:n=>query(collection,wheres,n),
      async get(){
        const docs=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([field,op,value])=>{
            const actual=store.get(path)[field];
            return op==='=='?actual===value:op==='<='?(actual?.toMillis?.()??actual)<=(value?.toMillis?.()??value):true;
          })).slice(0,limitN).map(snapshot);
        return {docs,size:docs.length};
      }};
    return q;
  }
  const tx={get:target=>target.path?Promise.resolve(snapshot(target.path)):target.get(),
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path)),
    set:(ref,data,options)=>{count(ref.path);store.set(ref.path,options?.merge?{...store.get(ref.path),...clone(data)}:clone(data));},
    create:(ref,data)=>{if(store.has(ref.path))throw Error('already exists');count(ref.path);store.set(ref.path,clone(data));},
    update:(ref,data)=>{count(ref.path);store.set(ref.path,{...store.get(ref.path),...clone(data)});},
    delete:ref=>{count(ref.path);store.delete(ref.path);}};
  return {store,doc,collection:name=>query(name),runTransaction:fn=>fn(tx),
    writesTo:prefix=>[...writes.entries()].filter(([path])=>path.startsWith(prefix)).reduce((sum,[,n])=>sum+n,0)};
}
function seedUser(db,uid){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],status:'online',
    economy:{gold:0,owned:[],points:0,wins:0,games:0}});
}

test('game steps checkpoint sparsely instead of writing every step (batch 10)',async()=>{
  const db=fakeDb();seedUser(db,'host');
  let now=1000000;
  const api=createService(db,()=>now);
  const call=(op,payload={})=>api('host',{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  const counts=()=>({rooms:db.writesTo('rooms/'),secrets:db.writesTo('roomSecrets/')});

  // fillBots changes seats only: one rooms write, no secret write.
  let before=counts();
  await call('fillBots',{roomId});
  assert.deepEqual(counts(),{rooms:before.rooms+1,secrets:before.secrets},'fillBots writes rooms only');

  // Starting creates state and seats: both documents, as before.
  before=counts();
  const started=await call('start',{roomId});
  assert.deepEqual(counts(),{rooms:before.rooms+1,secrets:before.secrets+1},'start writes both');

  // Poll-driven bot steps run in memory (batch 10): Firestore only gets
  // checkpoints at round boundaries and every 60s, never once per step.
  before=counts();
  let snapshot,steps=0,lastRevision=started.view.revision;
  for(let i=0;i<240;i++){
    now+=1700;
    snapshot=await call('poll',{roomId});
    if(snapshot.view.revision>lastRevision){steps++;lastRevision=snapshot.view.revision;}
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0)
      await call('readyRound',{roomId,round:snapshot.view.round});
  }
  const after=counts();
  assert.ok(steps>=40,`expected many steps, got ${steps}`);
  assert.ok(after.secrets-before.secrets<steps/3,
    `secret checkpointed ${after.secrets-before.secrets} times for ${steps} steps`);
  assert.ok(after.rooms-before.rooms<=6,
    `rooms written ${after.rooms-before.rooms} times for ${steps} steps (touch/reaction only)`);
  assert.ok((after.rooms-before.rooms)+(after.secrets-before.secrets)<steps/2,
    'total room-document writes are a small fraction of steps');
});

test('restart resumes from the last checkpoint exactly (batch 10)',async()=>{
  const db=fakeDb();seedUser(db,'host');
  let now=2000000;
  let api=createService(db,()=>now);
  const call=(op,payload={})=>api('host',{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await call('fillBots',{roomId});
  await call('start',{roomId});
  let snapshot;
  // Poll until a periodic checkpoint lands, then snapshot that exact state.
  for(let i=0;i<80&&(api.diagnostics().stats.checkpoints||0)<2;i++){
    now+=1700;snapshot=await call('poll',{roomId});
    if(snapshot.view.phase==='round_end'&&snapshot.view.winner<0)
      snapshot=await call('readyRound',{roomId,round:snapshot.view.round});
  }
  assert.ok((api.diagnostics().stats.checkpoints||0)>=2,'periodic checkpoint landed');
  const revision=snapshot.view.revision,scores=[...snapshot.view.scores];
  assert.ok(revision>5,'match advanced before restart');
  // A fresh service instance over the same store is a Render restart: the
  // checkpointed secret state must resume exactly at the checkpoint.
  api=createService(db,()=>now);
  const resumed=await call('poll',{roomId});
  assert.equal(resumed.view.revision,revision,'revision preserved across restart');
  assert.deepEqual(resumed.view.scores,scores,'scores preserved across restart');
  now+=1700;
  const continued=await call('poll',{roomId});
  assert.ok(continued.view.revision>=revision,'match continues after restart');
});

test('human move is memory-only until the next checkpoint (batch 10)',async()=>{
  const db=fakeDb();seedUser(db,'host');
  let now=3000000;
  const api=createService(db,()=>now);
  const call=(op,payload={})=>api('host',{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await call('fillBots',{roomId});
  await call('start',{roomId});
  let snapshot=null;
  for(let i=0;i<60&&!snapshot;i++){
    now+=1700;
    const polled=await call('poll',{roomId});
    const seat=polled.room.players.find(p=>p.uid==='host').index;
    if(polled.view.phase==='playing'&&polled.view.current===seat&&polled.view.legal.length&&!polled.view.presentation)
      snapshot=polled;
    if(polled.view.phase==='round_end'&&polled.view.winner<0)
      await call('readyRound',{roomId,round:polled.view.round});
  }
  assert.ok(snapshot,'host turn reached');
  const before={rooms:db.writesTo('rooms/'),secrets:db.writesTo('roomSecrets/')};
  await call('move',{roomId,action:'play',value:snapshot.view.legal[0],expectedRevision:snapshot.view.revision});
  assert.equal(db.writesTo('roomSecrets/'),before.secrets,'move writes no secret before checkpoint');
  assert.equal(db.writesTo('rooms/'),before.rooms,'move does not rewrite the room document');
});
