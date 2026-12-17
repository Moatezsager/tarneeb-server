'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,publicRoom,advance,PACE,paceOf}=require('../service');
const engine=require('../engine');

const rid=()=>randomBytes(16).toString('hex');
const reject=(p,code)=>assert.rejects(p,e=>e.code===code);

// Same minimal in-memory Firestore stand-in as batch1.test.js, plus
// collection().doc() for the deletion audit row.
function fakeDb(){
  const store=new Map();
  const clone=value=>{
    if(value instanceof Timestamp)return value;
    if(Array.isArray(value))return value.map(clone);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)]));
    return value;
  };
  const snapshot=path=>({exists:store.has(path),id:path.split('/').at(-1),ref:doc(path),
    data:()=>store.has(path)?clone(store.get(path)):undefined});
  function doc(path){
    return {id:path.split('/').at(-1),path,parent:{id:path.split('/').at(-2)},
      async get(){return snapshot(path);},
      async set(data,options){store.set(path,options?.merge?{...store.get(path),...clone(data)}:clone(data));},
      async update(data){store.set(path,{...store.get(path),...clone(data)});},
      async delete(){store.delete(path);}};
  }
  let auto=0;
  function query(collection,wheres=[],limitN=Infinity){
    const q={
      where:(field,op,value)=>query(collection,[...wheres,[field,op,value]],limitN),
      orderBy:()=>q,startAfter:()=>q,
      limit:n=>query(collection,wheres,n),
      doc:id=>doc(`${collection}/${id||'auto'+(++auto)}`),
      async get(){
        const docs=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([field,op,value])=>{
            const actual=store.get(path)[field];
            return op==='=='?actual===value:true;
          }))
          .slice(0,limitN).map(snapshot);
        return {docs,size:docs.length,empty:docs.length===0};
      }};
    return q;
  }
  const tx={
    get:target=>target.path?Promise.resolve(snapshot(target.path)):target.get(),
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path)),
    set:(ref,data,options)=>{store.set(ref.path,options?.merge?{...store.get(ref.path),...clone(data)}:clone(data));},
    create:(ref,data)=>{if(store.has(ref.path))throw Error('already exists');store.set(ref.path,clone(data));},
    update:(ref,data)=>{store.set(ref.path,{...store.get(ref.path),...clone(data)});},
    delete:ref=>{store.delete(ref.path);},
  };
  return {store,doc,collection:name=>query(name),runTransaction:fn=>fn(tx)};
}
function seedUser(db,uid,extra={}){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',lastSeen:Timestamp.fromMillis(900000),
    economy:{gold:0,owned:[],points:0,wins:0,games:0},...extra});
}
function harness(uids,options){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let now=1000000;
  const api=createService(db,()=>now,undefined,options);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  return {db,call,advance:ms=>{now+=ms;},now:()=>now};
}

// Batch 4: room pace (normal/fast) and clearer bot difficulty.
// Protocol stays 3; pace is an optional createRoom field.

test('pace defaults to normal for old clients and old rooms, fast is stored and listed',async()=>{
  const h=harness(['host','guest']);
  const old=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  assert.equal(old.room.pace,'normal','no pace field (old client) means normal');
  await h.call('host','leave',{roomId:old.room._id});
  const fast=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:0,isPublic:true,password:'',pace:'fast'});
  assert.equal(fast.room.pace,'fast');
  assert.equal(fast.room.difficulty,0,'difficulty still rides along for the room list');
  const listed=await h.call('guest','listRooms');
  assert.equal(listed.items.find(r=>r._id===fast.room._id).pace,'fast','pace visible in room list');
  await reject(h.call('guest','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:'',pace:'turbo'}),'invalid-argument');
  await reject(h.call('guest','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:'',pace:1}),'invalid-argument');
  // A room document written before pace existed reads as normal everywhere.
  const at=Timestamp.fromMillis(0);
  const legacy=publicRoom({status:'waiting',players:[],botSeats:[],createdAt:at,updatedAt:at,expiresAt:at});
  assert.equal(legacy.pace,'normal');
  assert.equal(paceOf({}),PACE.normal);assert.equal(paceOf({pace:'fast'}),PACE.fast);
  assert.equal(paceOf({pace:'bogus'}),PACE.normal);
});

test('fast pace shortens reveal, human, bot, collect and round-end deadlines only',async()=>{
  for(const [pace,reveal,human] of [['normal',4500,25],['fast',3000,15]]){
    const h=harness(['host']);
    const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:'',pace});
    const roomId=created.room._id;
    await h.call('host','fillBots',{roomId});
    const started=await h.call('host','start',{roomId});
    assert.equal(started.view.presentation,'reveal');
    assert.ok(Math.abs(started.view.presentation_remaining-reveal/1000)<0.01,`${pace} reveal ${reveal}ms`);
    // After the reveal the first turn deadline follows the pace table:
    // a connected human gets the human budget, a bot seat the bot budget.
    h.advance(reveal+1);
    const polled=await h.call('host','poll',{roomId});
    const seat=polled.room.players[0].index;
    const expected=polled.view.current===seat?human:(polled.view.phase==='swapping'?PACE[pace].swapBot:PACE[pace].bot);
    assert.ok(polled.view.turn_remaining<=expected&&polled.view.turn_remaining>expected-1.1,
      `${pace} turn budget ${expected}s, got ${polled.view.turn_remaining}`);
    assert.equal(polled.room.pace,pace,'pace visible in the waiting/playing room reply');
  }
  // Direct deadline math for the phases a short poll cannot reach.
  const room={pace:'fast',players:[{uid:'h',index:0,status:'connected'}]};
  const s=engine.start(['a','b','c','d'],61,1);
  s.presentation='';s.phase='collecting';s.turnDueAt=1000;s.trick=[13,14,15,16];s.lead=0;s.taken=[0,0,0,0];s.bids=[2,2,2,2];s.tricks=0;
  assert(advance(s,room,1000));
  assert.equal(s.turnDueAt,1000+PACE.fast.bot*1000,'next bot turn after fast collect');
  s.phase='round_end';s.winner=-1;s.turnDueAt=5000;s.readyUids=['h'];
  assert(advance(s,room,5000));
  assert.equal(s.presentation,'reveal');
  assert.equal(s.presentationUntil,5000+PACE.fast.reveal,'fast reveal after round end');
});

test('difficulty: easy bids lower than medium, medium and hard play identically',()=>{
  // Same hand, three difficulties: only the estimate offset differs, and
  // play choice for 1 vs 2 is the same best current policy (no noise).
  const s=engine.start(['a','b','c','d'],61,1);
  s.round=2;s.phase='bidding';s.current=0;s.dealer=3;s.bids=[-1,-1,-1,-1];s.scores=[0,0,0,0];
  s.hands[0]=[12,11,25,24,38,37,5,18,31,44,2,15,28].sort((a,b)=>a-b);
  const bid=d=>engine.ai({...s,difficulty:d},0).value;
  assert.ok(bid(0)<=bid(1),'easy never outbids medium on the same hand');
  assert.ok(bid(2)>=bid(1),'hard never underbids medium on the same hand');
  s.phase='playing';s.lead=0;s.current=0;s.trick=[-1,-1,-1,-1];s.played=[];s.broken=true;
  s.bids=[3,3,3,3];s.taken=[0,0,0,0];s.tricks=0;
  assert.deepEqual(engine.ai({...s,difficulty:1},0),engine.ai({...s,difficulty:2},0),
    'medium (default) and hard share the best current play policy');
  // Easy still only ever plays a legal card, from its own observation.
  for(let i=0;i<50;i++){
    const a=engine.ai({...s,difficulty:0},0);
    assert.ok(engine.legal(s,0).includes(a.value),'easy mistake is still a legal card');
  }
});
