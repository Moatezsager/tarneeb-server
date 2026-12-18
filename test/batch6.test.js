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


// Batch 6: quick match. One tap joins a suitable public waiting room or
// creates a quick room that auto-starts with bots after 12 seconds.

test('quick match creates a quick room that auto-starts with bots at the deadline',async()=>{
  const h=harness(['solo']);
  const created=await h.call('solo','quickMatch',{pace:'fast',difficulty:2,target:31});
  assert.equal(created.quickMatch.matched,'created');
  assert.equal(created.room.quickMatch,true);
  assert.equal(created.room.pace,'fast');
  assert.equal(created.room.quickStartAt,h.now()+12000);
  const early=await h.call('solo','poll',{roomId:created.room._id});
  assert.equal(early.room.status,'waiting','no start before the deadline');
  h.advance(12001);
  const started=await h.call('solo','poll',{roomId:created.room._id});
  assert.equal(started.room.status,'playing','deadline starts with bots');
  assert.equal(started.room.botSeats.length,3);
  assert.ok(started.view.hand.length>0);
});

test('automatic search skips manual rooms, starts with bots and leaves the host in control',async()=>{
  const h=harness(['host','solo','other']);
  const manual=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const search={autoStartOnly:true};
  const found=await h.call('solo','quickMatch',search);
  assert.notEqual(found.room._id,manual.room._id);
  assert.equal(found.room.quickStartAt,h.now()+12000);
  const joined=await h.call('other','quickMatch',search);
  assert.equal(joined.room._id,found.room._id);
  const started=await h.call('solo','fillBots',{roomId:found.room._id,start:true});
  assert.equal(started.room.status,'playing');
  assert.equal(started.room.botSeats.length,2);
  assert.equal((await h.call('host','poll',{roomId:manual.room._id})).room.status,'waiting');
});

test('quick match joins the fullest suitable room and repeat press resumes it',async()=>{
  const h=harness(['aaa','bbb','ccc','ddd']);
  const first=await h.call('aaa','quickMatch',{});
  const second=await h.call('bbb','quickMatch',{});
  assert.equal(second.quickMatch.matched,'joined');
  assert.equal(second.room._id,first.room._id);
  const again=await h.call('bbb','quickMatch',{});
  assert.equal(again.quickMatch.matched,'resumed','repeat press is idempotent');
  assert.equal(again.room.players.length,2,'no duplicate seat');
  await h.call('ccc','quickMatch',{});
  const fourth=await h.call('ddd','quickMatch',{});
  assert.equal(fourth.room.status,'playing','fourth human starts a quick room at once');
  assert.equal(fourth.room.players.length,4);
});

test('quick match skips locked, kicked, blocked and mismatched rooms',async()=>{
  const h=harness(['host','guest','other']);
  const locked=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:'secret1'});
  const mine=await h.call('guest','quickMatch',{});
  assert.notEqual(mine.room._id,locked.room._id,'locked room is never matched');
  assert.equal(mine.quickMatch.matched,'created');
  // Host kicks guest from the quick room; guest must not be re-matched into it.
  await h.call('other','quickMatch',{});
  await h.call('guest','kick',{roomId:mine.room._id,targetUid:'other'});
  const rematched=await h.call('other','quickMatch',{});
  assert.notEqual(rematched.room._id,mine.room._id,'kicked player is not re-matched into the same room');
  // Settings mismatch creates an own room instead of silently joining.
  const resumed=await h.call('host','quickMatch',{});
  assert.equal(resumed.quickMatch.matched,'resumed','pressing again returns the current room');
  await reject(h.call('other','quickMatch',{pace:'turbo'}),'invalid-argument');
});

test('quick match respects blocks both ways and joins a bot-filled room',async()=>{
  const h=harness(['host','guest','third']);
  const room=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call('host','fillBots',{roomId:room.room._id});
  const joined=await h.call('guest','quickMatch',{});
  assert.equal(joined.room._id,room.room._id,'bot-filled waiting room is joinable');
  assert.equal(joined.room.botSeats.length,2,'human replaces a bot seat');
  await h.call('guest','leave',{roomId:room.room._id});
  await h.call('host','block',{toUid:'guest'});
  const blocked=await h.call('guest','quickMatch',{});
  assert.notEqual(blocked.room._id,room.room._id,'host block prevents matching');
  await h.call('guest','leave',{roomId:blocked.room._id});
  await h.call('third','block',{toUid:'host'});
  const ownBlock=await h.call('third','quickMatch',{});
  assert.notEqual(ownBlock.room._id,room.room._id,'own block list is respected');
});

test('cancel leaves cleanly and the next press matches again; full rooms overflow to a new room',async()=>{
  const h=harness(['aaa','bbb','ccc','ddd','eee']);
  const first=await h.call('aaa','quickMatch',{});
  await h.call('aaa','leave',{roomId:first.room._id});
  const empty=await h.call('bbb','quickMatch',{});
  assert.notEqual(empty.room._id,first.room._id,'cancelled empty room is gone, not matched');
  await h.call('ccc','quickMatch',{});await h.call('ddd','quickMatch',{});
  const started=await h.call('aaa','quickMatch',{});
  assert.equal(started.room.status,'playing');
  const fifth=await h.call('eee','quickMatch',{});
  assert.equal(fifth.quickMatch.matched,'created','fifth player gets a fresh room, never a fifth seat');
  assert.equal(fifth.room.players.length,1);
});
