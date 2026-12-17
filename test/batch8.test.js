'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const engine=require('../engine');
const {createService,advance,reply,AUTOPILOT_SECONDS,UPGRADE_MESSAGE}=require('../service');
const {createHttpServer}=require('../http');
const {createAdmin}=require('../admin');
const {createNotifications}=require('../notifications');
const {AppError}=require('../errors');

const rid=()=>randomBytes(16).toString('hex');

// Same minimal in-memory Firestore stand-in as batch7.test.js, plus a write
// counter so chat's no-extra-write promise is measured, not assumed.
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
  function query(collection,wheres=[],limitN=Infinity){
    const q={
      where:(field,op,value)=>query(collection,[...wheres,[field,op,value]],limitN),
      orderBy:()=>q,startAfter:()=>q,
      limit:n=>query(collection,wheres,n),
      doc:id=>doc(`${collection}/${id||'auto'+(++auto)}`),
      async add(data){const ref=doc(`${collection}/auto${++auto}`);await ref.set(data);return ref;},
      async get(){
        const docs=[...store.keys()]
          .filter(path=>path.startsWith(collection+'/')&&path.split('/').length===collection.split('/').length+1)
          .filter(path=>wheres.every(([field,op,value])=>{
            const actual=store.get(path)[field];
            return op==='=='?actual===value:true;
          })).slice(0,limitN).map(snapshot);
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
  return {store,doc,collection:name=>query(name),runTransaction:fn=>fn(tx),
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path)),
    writesTo:prefix=>[...writes.entries()].filter(([path])=>path.startsWith(prefix)).reduce((sum,[,n])=>sum+n,0)};
}
function seedUser(db,uid){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',lastSeen:Timestamp.fromMillis(900000),
    economy:{gold:0,owned:[],points:0,wins:0,games:0}});
}
function harness(uids,options){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let now=1000000;
  const api=createService(db,()=>now,undefined,options);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  return {db,api,call,advance:ms=>{now+=ms;},now:()=>now};
}
function editState(h,roomId,fn){
  const secret=h.db.store.get(`roomSecrets/${roomId}`),state=JSON.parse(secret.state);
  fn(state);secret.state=JSON.stringify(state);
  // Batch 10: a playing room is authoritative in memory, so a fixture that
  // rewrites the persisted checkpoint must invalidate the live entry,
  // exactly as admin/maintenance invalidation does in production.
  h.api.invalidateRoom(roomId);
  return state;
}
async function startedRoom(h,host='host'){
  const created=await h.call(host,'createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  assert.deepEqual(created.view.autopilot,[false,false,false,false],'waiting view carries the autopilot contract');
  const roomId=created.room._id;
  await h.call(host,'fillBots',{roomId});
  const started=await h.call(host,'start',{roomId});
  return {roomId,seat:started.room.players.find(p=>p.uid===host).index,code:created.room.code};
}

// --- Idle autopilot: direct advance() with a virtual clock ---

function idleFixture(pace='normal',status='connected'){
  const at=Timestamp.fromMillis(0);
  const room={pace,status:'playing',players:[{uid:'h',index:0,status}],chat:[],
    createdAt:at,updatedAt:at,expiresAt:Timestamp.fromMillis(6*3600000)};
  const s=engine.start(['h','b1','b2','b3'],61,1);
  Object.assign(s,{phase:'playing',presentation:'',current:0,lead:0,trick:[-1,-1,-1,-1],
    turn_seconds:pace==='fast'?15:25,turnDueAt:(pace==='fast'?15:25)*1000});
  return {room,s};
}
// Step deadline-by-deadline until seat 0 is to act again; returns the budget
// that was actually granted for that turn.
function untilSeat0(s,room){
  for(let i=0;i<24;i++){
    if(s.current===0&&s.phase==='playing'&&!s.presentation)return s.turn_seconds;
    const due=s.turnDueAt;
    assert(advance(s,room,due),'a due step always advances');
    if(s.current===0&&s.phase==='playing'&&!s.presentation)
      assert.equal(s.turnDueAt-due,s.turn_seconds*1000,'deadline matches the visible budget');
  }
  assert.fail('seat 0 never came back');
}

test('two full timeouts switch the seat to a visible 6s autopilot budget',()=>{
  for(const pace of ['normal','fast']){
    const {room,s}=idleFixture(pace);
    const full=pace==='fast'?15:25;
    assert.equal(advance(s,room,s.turnDueAt-1),false,'nothing happens before the deadline');
    assert(advance(s,room,s.turnDueAt));
    assert.equal(s.idleStreak[0],1,`${pace}: first missed full budget counts`);
    assert.equal(untilSeat0(s,room),full,`${pace}: one timeout is not autopilot yet`);
    assert.deepEqual(reply(room,s,'h',0).view.autopilot,[false,false,false,false]);
    assert(advance(s,room,s.turnDueAt));
    assert.equal(s.idleStreak[0],2,`${pace}: second consecutive timeout counts`);
    assert.equal(untilSeat0(s,room),AUTOPILOT_SECONDS,`${pace}: autopilot budget is 6s`);
    assert.equal(AUTOPILOT_SECONDS,6);
    const view=reply(room,s,'h',s.turnDueAt-6000).view;
    assert.deepEqual(view.autopilot,[true,false,false,false],'autopilot is visible per seat');
    assert.equal(view.turn_seconds,6,'turn_seconds reflects the autopilot budget');
    assert.equal('idleStreak' in view,false,'the internal streak never leaks');
    assert.equal(advance(s,room,s.turnDueAt-1),false,'the human still gets the 6s');
    assert(advance(s,room,s.turnDueAt),'then the bot plays the seat');
    assert.equal(s.idleStreak[0],2,'autopilot deadlines do not grow the streak');
  }
});

test('bot-paced deadlines and virtual catch-up never inflate the streak',()=>{
  // Seat disconnected when its deadline was set: bot pace, not a missed
  // full budget, so no count even though a bot plays the turn.
  const away=idleFixture('normal','disconnected');
  away.s.turn_seconds=1.6;away.s.turnDueAt=1600;
  assert(advance(away.s,away.room,1600));
  assert.equal(away.s.idleStreak?.[0]??0,0,'disconnected-paced timeout does not count');
  // One poll two minutes late: catch-up plays the missed turns on virtual
  // due times; each genuinely missed full budget counts exactly once and
  // later autopilot steps in the same catch-up add nothing.
  const {room,s}=idleFixture();
  s.idleStreak=[1,0,0,0];
  assert(advance(s,room,25000+120000));
  assert.equal(s.idleStreak[0],2,'the one missed full budget in catch-up counts once');
  advance(s,room,25000+240000);
  assert.equal(s.idleStreak[0],2,'further catch-up never inflates past autopilot');
});

// --- Idle autopilot through the service: wake paths ---

test('polling never wakes an idle seat; move and chat restore it at once',async()=>{
  const h=harness(['host']);
  const {roomId,seat}=await startedRoom(h);
  const arm=()=>editState(h,roomId,state=>{
    Object.assign(state,{phase:'playing',presentation:'',current:seat,lead:seat,
      trick:[-1,-1,-1,-1],winner:-1,turn_seconds:6,turnDueAt:h.now()+6000});
    state.idleStreak=[0,0,0,0];state.idleStreak[seat]=2;
  });
  arm();
  let polled=await h.call('host','poll',{roomId});
  assert.equal(polled.view.autopilot[seat],true);
  assert.equal(polled.view.turn_seconds,6);
  h.advance(1000);
  polled=await h.call('host','poll',{roomId});
  assert.equal(polled.view.autopilot[seat],true,'polling alone does not reset the streak');
  const moved=await h.call('host','move',{roomId,action:'play',value:polled.view.legal[0],expectedRevision:polled.view.revision});
  assert.deepEqual(moved.view.autopilot,[false,false,false,false],'a successful move restores the seat immediately');
  // Chat wakes too, and a seat restored mid-turn gets the full budget back.
  arm();
  const chatted=await h.call('host','chat',{roomId,text:'رجعت'});
  assert.equal(chatted.view.autopilot[seat],false,'chat restores the seat');
  assert.equal(chatted.view.turn_seconds,25);
  assert.ok(chatted.view.turn_remaining>20,'restored seat gets the full human budget from now');
  // Ordinary chat (no streak to reset) writes no secret document.
  h.advance(3100);
  const secretWrites=h.db.writesTo('roomSecrets/');
  await h.call('host','chat',{roomId,text:'تمام'});
  assert.equal(h.db.writesTo('roomSecrets/'),secretWrites,'ordinary chat adds no state write');
  // Batch 10: the reset lives in memory until a checkpoint; the next chat
  // after the checkpoint window persists it with the state.
  h.advance(60000);
  await h.call('host','chat',{roomId,text:'لسا هنا'});
  assert.equal(JSON.parse(h.db.store.get(`roomSecrets/${roomId}`).state).idleStreak[seat],0,
    'the reset is persisted at the next checkpoint');
});

test('ready wakes the seat and a new round resets every streak',async()=>{
  const h=harness(['host']);
  const {roomId}=await startedRoom(h);
  const before=editState(h,roomId,state=>{
    Object.assign(state,{phase:'round_end',presentation:'',winner:-1,turnDueAt:h.now()+15000});
    state.idleStreak=[2,2,2,2];delete state.readyUids;
  });
  const ready=await h.call('host','readyRound',{roomId,round:before.round});
  assert.equal(ready.view.round,before.round+1,'all-ready starts the next round');
  assert.deepEqual(ready.view.autopilot,[false,false,false,false],'new round resets autopilot for every seat');
});

// --- Old-client protocol gate ---

test('protocol other than 3 is upgrade-required and executes nothing',async()=>{
  const h=harness(['host']);
  for(const protocolVersion of [2,4,undefined]){
    await assert.rejects(
      h.api('host',{op:'createRoom',payload:{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''},requestId:rid(),protocolVersion}),
      e=>e.code==='upgrade-required'&&e.message===UPGRADE_MESSAGE);
  }
  assert.equal([...h.db.store.keys()].filter(k=>k.startsWith('rooms/')).length,0,'no operation ran for an old client');
  const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  assert.ok(created.room._id,'current protocol 3 clients are unaffected');
});

async function httpFixture(t,options={}){
  const notifications=createNotifications();
  let verified=0;const revoked=new Set();
  const auth={async verifyIdToken(token,check){
    verified++;assert.equal(check,true,'revocation is always checked on a real verify');
    if(revoked.has(token))throw Error('revoked');
    return {uid:token.split(':')[0],exp:Date.now()/1000+3600};
  }};
  const execute=async(uid,data)=>{
    if(data.protocolVersion!==3)throw new AppError('upgrade-required',UPGRADE_MESSAGE);
    return {uid};
  };
  execute.stats={};execute.diagnostics=()=>({});
  const server=createHttpServer({auth,execute,admin:async()=>({}),adminUids:new Set(['owner']),
    origin:'https://fixture.invalid',webOrigins:[],notifications,...options});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();notifications.close();}));
  const base=`http://127.0.0.1:${server.address().port}`;
  const post=(data,token='player:t1')=>fetch(base+'/online',{method:'POST',
    headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
    body:JSON.stringify({data})});
  return {server,base,post,notifications,revoked,verified:()=>verified};
}

test('health advertises minProtocolVersion and old clients get HTTP 426',async t=>{
  const f=await httpFixture(t);
  const health=await fetch(f.base+'/health').then(r=>r.json());
  assert.equal(health.protocolVersion,3);
  assert.equal(health.minProtocolVersion,3);
  const old=await f.post({op:'poll',payload:{},protocolVersion:2});
  assert.equal(old.status,426);
  const body=await old.json();
  assert.equal(body.error.code,'upgrade-required');
  assert.equal(body.error.status,'UPGRADE_REQUIRED');
  assert.equal(body.error.message,'إصدار اللعبة قديم؛ حدّث اللعبة أو أعد تحميل الصفحة');
  f.notifications.publish('player',{kind:'requests'});
  const listenOld=await f.post({op:'listenNotifications',payload:{cursor:''},protocolVersion:2});
  assert.equal(listenOld.status,426,'notifications gate old clients too');
  assert.equal((await listenOld.json()).error.code,'upgrade-required');
  const badCursor=await f.post({op:'listenNotifications',payload:{cursor:'junk'},protocolVersion:3});
  assert.equal(badCursor.status,400,'a bad cursor on protocol 3 stays invalid-argument');
  assert.equal((await f.post({op:'poll',payload:{},protocolVersion:3})).status,200,'protocol 3 unaffected');
});

// --- Token verification cache ---

test('N requests with one token verify once; invalidation re-verifies at once',async t=>{
  const f=await httpFixture(t);
  for(let i=0;i<10;i++)assert.equal((await f.post({op:'poll',protocolVersion:3})).status,200);
  assert.equal(f.verified(),1,'10 requests, 1 network verify');
  await f.post({op:'poll',protocolVersion:3},'player:t2');
  assert.equal(f.verified(),2,'a different token verifies separately');
  await f.post({op:'poll',protocolVersion:3},'other:t1');
  assert.equal(f.verified(),3);
  f.server.invalidateTokens('player');
  await f.post({op:'poll',protocolVersion:3});
  assert.equal(f.verified(),4,'after invalidation the next request re-verifies');
  await f.post({op:'poll',protocolVersion:3});
  assert.equal(f.verified(),4,'and caches again');
  await f.post({op:'poll',protocolVersion:3},'other:t1');
  assert.equal(f.verified(),4,'invalidation is scoped to the uid');
  f.revoked.add('bad:t');
  assert.equal((await f.post({op:'poll',protocolVersion:3},'bad:t')).status,401);
  assert.equal((await f.post({op:'poll',protocolVersion:3},'bad:t')).status,401);
  assert.equal(f.verified(),6,'failures are never cached');
});

test('token cache expires and evicts oldest past its cap',async t=>{
  const f=await httpFixture(t,{tokenCacheMs:250,tokenCacheMax:2});
  const call=token=>f.post({op:'poll',protocolVersion:3},token);
  await call('a:t');await call('a:t');
  assert.equal(f.verified(),1);
  await new Promise(resolve=>setTimeout(resolve,300));
  await call('a:t');
  assert.equal(f.verified(),2,'expired entry re-verifies');
  await call('b:t');await call('c:t');
  assert.equal(f.verified(),4);
  await call('b:t');
  assert.equal(f.verified(),4,'recent entries stay cached');
  await call('a:t');
  assert.equal(f.verified(),5,'oldest entry was evicted at the cap');
});

test('admin disable, revoke and delete invalidate tokens; enable does not',async()=>{
  const db=fakeDb();seedUser(db,'player');
  const invalidated=[];
  const auth={async updateUser(){},async revokeRefreshTokens(){}};
  const admin=createAdmin(db,auth,new Set(['owner']),null,null,uid=>invalidated.push(uid));
  await admin('owner','userStatus',{uid:'player',disabled:true});
  assert.deepEqual(invalidated,['player'],'disable invalidates immediately');
  await admin('owner','userStatus',{uid:'player',disabled:false});
  assert.deepEqual(invalidated,['player'],'re-enable needs no invalidation');
  await admin('owner','revokeSessions',{uid:'player'});
  assert.deepEqual(invalidated,['player','player'],'session revoke invalidates');
  await admin('owner','deleteUser',{uid:'player',confirm:'player'});
  assert.deepEqual(invalidated,['player','player','player'],'admin deletion invalidates');
});

test('self-deletion invalidates cached tokens too',async()=>{
  const invalidated=[];
  const h=harness(['host'],{invalidateTokens:uid=>invalidated.push(uid)});
  const result=await h.call('host','deleteAccount',{confirm:'DELETE'});
  assert.equal(result.status,'deleting');
  assert.deepEqual(invalidated,['host']);
});

// --- Disconnect, rejoin, restart ---

test('rejoin and reconnect never duplicate a seat or lose the turn',async()=>{
  const h=harness(['host','guest']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  await h.call('host','fillBots',{roomId});
  const started=await h.call('host','start',{roomId});
  const guestSeat=started.room.players.find(p=>p.uid==='guest').index;
  const rejoined=await h.call('guest','joinRoom',{code:created.room.code,password:''});
  assert.equal(rejoined.room.players.length,2,'rejoining mid-match adds no seat');
  assert.equal(rejoined.room.players.find(p=>p.uid==='guest').index,guestSeat,'same seat after rejoin');
  assert.equal(new Set(rejoined.room.players.map(p=>p.index)).size,2);
  // Guest drops for 50s: the table marks the seat disconnected, bots cover
  // its turns, and reconnecting restores the same seat as connected.
  h.advance(50000);
  const hostView=await h.call('host','poll',{roomId});
  assert.equal(hostView.room.players.find(p=>p.uid==='guest').status,'disconnected');
  const back=await h.call('guest','poll',{roomId});
  assert.equal(back.room.players.length,2);
  assert.equal(back.room.players.find(p=>p.uid==='guest').index,guestSeat,'same seat after reconnect');
  assert.equal(back.room.players.find(p=>p.uid==='guest').status,'connected');
  assert.equal(back.view.seat,guestSeat,'the returning player keeps their hand/seat');
});

test('a fresh service on the same database resumes the match and autopilot',async()=>{
  const h=harness(['host','guest']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  await h.call('host','fillBots',{roomId});
  const started=await h.call('host','start',{roomId});
  const hostSeat=started.room.players.find(p=>p.uid==='host').index;
  const botSeat=[0,1,2,3].find(i=>!started.room.players.some(p=>p.index===i));
  const armed=editState(h,roomId,state=>{
    Object.assign(state,{phase:'playing',presentation:'',current:botSeat,lead:botSeat,
      trick:[-1,-1,-1,-1],winner:-1,turn_seconds:1.6,turnDueAt:h.now()+1600});
    state.idleStreak=[0,0,0,0];state.idleStreak[hostSeat]=2;
  });
  // Render restart: brand-new service instance, same database and clock.
  const api=createService(h.db,h.now);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  const resumed=await call('host','poll',{roomId});
  assert.equal(resumed.view.revision,armed.revision,'revision preserved across restart');
  assert.deepEqual(resumed.view.scores,armed.scores,'scores preserved across restart');
  assert.equal(resumed.view.autopilot[hostSeat],true,'autopilot streak survives restart');
  assert.equal(resumed.room.players.length,2,'no seat duplicated or lost');
  h.advance(1700);
  const continued=await call('host','poll',{roomId});
  assert.ok(continued.view.revision>armed.revision,'the resumed match keeps playing');
});
