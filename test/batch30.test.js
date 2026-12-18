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
const {normalizeEconomy,progressView,applyMatchProgress,libyaDay,libyaResetAt}=require('../account-data');

test('batch30: one press fills and starts atomically, retry converges',async()=>{
  const db=fakeDb();seedUser(db,'host');seedUser(db,'guest');
  let now=Date.UTC(2026,11,18,8,0,0);
  const api=createService(db,()=>now);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:false,password:'1234'});
  const roomId=created.room._id;
  // Guest cannot fill+start.
  await assert.rejects(call('guest','fillBots',{roomId,start:true}),/المضيف فقط|لست|عضو/);
  // Host alone: one request, seats filled, match playing.
  const counts=()=>({rooms:db.writesTo('rooms/'),secrets:db.writesTo('roomSecrets/')});
  const before=counts();
  const started=await call('host','fillBots',{roomId,start:true});
  assert.equal(started.room.status,'playing');
  assert.equal(started.room.botSeats.length,3);
  assert.deepEqual([...started.room.players.map(p=>p.index),...started.room.botSeats].sort(),[0,1,2,3]);
  assert.ok(started.view.hand.length===13,'host dealt in');
  assert.deepEqual(counts(),{rooms:before.rooms+1,secrets:before.secrets+1},
    'fill+start is one rooms write and one secret write, not two round trips');
  // Retry of the same press after a lost response converges, no error.
  const retry=await call('host','fillBots',{roomId,start:true});
  assert.equal(retry.room.status,'playing');
  // Plain fillBots keeps the old already-started error; bad start type too.
  await assert.rejects(call('host','fillBots',{roomId}),/بدأت/);
  await assert.rejects(call('host','fillBots',{roomId,start:'yes'}),/غير صالح/);
  await assert.rejects(call('host','fillBots',{roomId,start:true,extra:1}),/حقول/);
});

test('batch30: fill-only still waits, partial humans fill+start',async()=>{
  const db=fakeDb();seedUser(db,'host');seedUser(db,'guest');
  let now=Date.UTC(2026,11,18,9,0,0);
  const api=createService(db,()=>now);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  const created=await call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await call('guest','joinRoom',{code:created.room.code});
  const filled=await call('host','fillBots',{roomId});
  assert.equal(filled.room.status,'waiting','fill-only does not start');
  assert.equal(filled.room.botSeats.length,2);
  const started=await call('host','fillBots',{roomId,start:true});
  assert.equal(started.room.status,'playing');
  assert.equal(started.room.players.length,2);
  assert.equal(started.room.botSeats.length,2);
});

test('batch30: mission levels and bonus pay once, today progress preserved',()=>{
  const now=Date.UTC(2026,11,18,12,0,0),day=libyaDay(now);
  // A player mid-day under the old rules: level-1 play+human already paid.
  const e=normalizeEconomy({gold:100,missionDay:day,missionPlay:1,missionRounds:1,
    missionHuman:1,missionPaidMask:0b101});
  let view=progressView(e,now);
  assert.equal(view.missions[0].paid,true);
  assert.equal(view.missions[0].level,2);
  assert.equal(view.missions[0].count,1);
  assert.equal(view.missionsBonus.done,false);
  assert.ok(view.resetsAt>now&&view.daily.resetsAt===view.resetsAt);
  assert.equal(libyaDay(view.resetsAt),libyaDay(now+86400000),'reset lands on next Libya day');
  assert.equal(libyaResetAt(now)-now,10*3600000,'14:00 Tripoli resets in 10h');
  // Second human match, 3 more round wins: rounds L1+L2, play L2, human
  // L2 and the all-complete bonus land together, exactly once.
  const ctx={seated:true,won:true,roundsWon:3,flawless:false,human:true,friend:false,day};
  const out=applyMatchProgress(e,ctx,0);
  assert.equal(out.missionGold,6+4+3+5+4,'rounds 6+4, play2 3, human2 5, bonus 4');
  assert.deepEqual(out.completed.map(m=>[m.id,m.level]),
    [['play',2],['rounds',1],['rounds',2],['human',2],['all',1]]);
  assert.equal(e.gold,122);
  const again=applyMatchProgress(e,ctx,0);
  assert.equal(again.missionGold,0,'nothing pays twice');
  assert.deepEqual(again.completed,[]);
  view=progressView(e,now);
  assert.ok(view.missions.every(m=>m.done&&m.done2&&m.paid&&m.paid2&&m.level===3));
  assert.deepEqual(view.missionsBonus,{reward:4,done:true,paid:true});
  // Next Libya day resets counters and mask.
  const tomorrow=progressView(e,now+86400000);
  assert.ok(tomorrow.missions.every(m=>m.count===0&&!m.done&&m.level===1));
  assert.equal(tomorrow.missionsBonus.done,false);
  // Leaver earns nothing, as before.
  const left=normalizeEconomy({gold:0});
  assert.equal(applyMatchProgress(left,{...ctx,seated:false},0).missionGold,0);
});
