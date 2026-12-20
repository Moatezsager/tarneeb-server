'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,spectatorView,MAX_SPECTATORS}=require('../service');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Same in-memory Firestore stand-in as batch12, plus serialized transactions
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
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',
    lastSeen:Timestamp.fromMillis(NOON),
    economy:{gold:0,owned:[],points:0,wins:0,games:0,...economy}});
}
function harness(uids,now=NOON){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  let clock=now;
  const api=createService(db,()=>clock);
  const call=(uid,op,payload={},requestId=rid())=>api(uid,{op,payload,requestId,protocolVersion:3});
  return {db,api,call,advance:ms=>{clock+=ms;},setNow:value=>{clock=value;},now:()=>clock};
}

const userOf=(h,uid)=>h.db.store.get(`users/${uid}`);
const roomOf=(h,roomId)=>h.db.store.get(`rooms/${roomId}`);
const secretOf=(h,roomId)=>h.db.store.get(`roomSecrets/${roomId}`);
function befriend(h,a,b){
  for(const [own,other] of [[a,b],[b,a]])
    userOf(h,own).contacts.push({uid:other,name:other,avatar:'avatar_1',searchId:'LY-'+other.toUpperCase(),country:'LY',createdAt:NOON});
}
async function startedRoom(h,host,{isPublic=true,password='',guests=[]}={}){
  const created=await h.call(host,'createRoom',{mode:'FFA',target:61,difficulty:1,isPublic,password});
  const roomId=created.room._id;
  for(const guest of guests)await h.call(guest,'joinRoom',{code:created.room.code,password});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  await h.call(host,'poll',{roomId}); // load the live entry
  return {roomId,code:created.room.code};
}
const totalWrites=h=>[...h.db.writes.values()].reduce((sum,n)=>sum+n,0);
function numbersIn(value,out=[]){
  if(typeof value==='number')out.push(value);
  else if(Array.isArray(value))for(const item of value)numbersIn(item,out);
  else if(value&&typeof value==='object')for(const item of Object.values(value))numbersIn(item,out);
  return out;
}

test('batch13 social: incoming/outgoing requests and invites with badge counts',async()=>{
  const h=harness(['aaa','bbb','ccc','ddd']);
  Object.assign(userOf(h,'aaa'),{frame:'emerald',effect:'orbit'});
  Object.assign(userOf(h,'bbb'),{frame:'royal',effect:'comet'});
  Object.assign(userOf(h,'ccc'),{frame:'lunar',effect:'aurora'});
  Object.assign(userOf(h,'ddd'),{frame:'falcon',effect:'pulse'});
  befriend(h,'aaa','bbb');befriend(h,'aaa','ccc');
  await h.call('ddd','requestFriend',{toUid:'aaa'});          // incoming request
  await h.call('aaa','requestFriend',{toUid:'bbb'}).catch(()=>{}); // already friends: no doc
  userOf(h,'aaa').contacts=userOf(h,'aaa').contacts.filter(f=>f.uid!=='bbb');
  userOf(h,'bbb').contacts=[];
  await h.call('aaa','requestFriend',{toUid:'bbb'});          // outgoing request
  const bRoom=await h.call('bbb','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  befriend(h,'aaa','bbb');
  await h.call('bbb','invite',{roomId:bRoom.room._id,toUid:'aaa'}); // incoming invite
  const aRoom=await h.call('aaa','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call('aaa','invite',{roomId:aRoom.room._id,toUid:'ccc'}); // outgoing invite

  const social=await h.call('aaa','social');
  assert.deepEqual(social.counts,{requestsIn:1,requestsOut:1,invitesIn:1,invitesOut:1,badge:2});
  assert.equal(social.requestsIn[0].fromUid,'ddd');
  assert.deepEqual([social.requestsIn[0].fromFrame,social.requestsIn[0].fromEffect],['falcon','pulse']);
  assert.deepEqual([social.requestsOut[0].toFrame,social.requestsOut[0].toEffect],['royal','comet']);
  assert.deepEqual([social.invitesIn[0].fromFrame,social.invitesIn[0].fromEffect],['royal','comet']);
  assert.deepEqual([social.invitesOut[0].toFrame,social.invitesOut[0].toEffect],['lunar','aurora']);
  assert.equal(social.requestsOut[0].toUid,'bbb');
  assert.equal(social.requestsOut[0].toName,'bbb');
  assert.equal(social.requestsOut[0].toAvatar,'avatar_1');
  assert.equal(social.invitesIn[0].fromUid,'bbb');
  assert.equal(social.invitesIn[0].roomId,bRoom.room._id);
  assert.equal(social.invitesOut[0].toUid,'ccc');
  assert.equal(social.invitesOut[0].toName,'ccc');
  assert.ok(social.requestsIn[0].expiresAt>social.requestsIn[0].createdAt);

  // Cancelling a sent invite is idempotent and clears the outgoing list.
  assert.equal((await h.call('aaa','cancelInvite',{roomId:aRoom.room._id,toUid:'ccc'})).status,'cancelled');
  assert.equal((await h.call('aaa','cancelInvite',{roomId:aRoom.room._id,toUid:'ccc'})).status,'cancelled');
  assert.equal((await h.call('aaa','social')).counts.invitesOut,0);
  assert.equal((await h.call('ccc','social')).counts.invitesIn,0);

  // A blocked sender disappears from incoming lists and the badge.
  await h.call('aaa','block',{toUid:'ddd'});
  const after=await h.call('aaa','social');
  assert.equal(after.counts.requestsIn,0);
  assert.equal(after.counts.badge,1); // only b's invite remains
});

test('batch13 presence: friends online/in-match/offline from memory, watchable public table only',async()=>{
  const h=harness(['aaa','bbb','ccc','ddd','eee']);
  befriend(h,'aaa','bbb');befriend(h,'aaa','ccc');befriend(h,'aaa','ddd');
  const writesBefore=h.db.writesTo('users/ccc');
  await h.call('ccc','presence',{online:true});
  assert.equal(h.db.writesTo('users/ccc'),writesBefore,'online heartbeat writes nothing');
  const pub=await startedRoom(h,'bbb');
  const priv=await startedRoom(h,'ddd',{isPublic:false});
  const friends=await h.call('aaa','friends');
  const byUid=Object.fromEntries(friends.items.map(f=>[f.uid,f]));
  assert.equal(byUid.bbb.presence,'in_match');
  assert.equal(byUid.bbb.status,'online');
  assert.equal(byUid.bbb.spectateRoomId,pub.roomId);
  assert.equal(byUid.ccc.presence,'online');
  assert.equal(byUid.ccc.spectateRoomId,'');
  assert.equal(byUid.ddd.presence,'in_match');
  assert.equal(byUid.ddd.spectateRoomId,''); // private table is never watchable
  assert.ok(priv.roomId);

  // Profile: friend sees in-match + watchable room, a stranger does not.
  const friendView=await h.call('aaa','publicProfile',{uid:'bbb'});
  assert.equal(friendView.profile.presence,'in_match');
  assert.equal(friendView.profile.spectateRoomId,pub.roomId);
  const strangerView=await h.call('eee','publicProfile',{uid:'bbb'});
  assert.notEqual(strangerView.profile.presence,'in_match');
  assert.equal(strangerView.profile.spectateRoomId,'');

  // Activity window: c goes offline after ONLINE_MS without an operation,
  // while b stays in-match through room polls.
  h.advance(201000);
  await h.call('bbb','poll',{roomId:pub.roomId});
  const later=Object.fromEntries((await h.call('aaa','friends')).items.map(f=>[f.uid,f]));
  assert.equal(later.ccc.presence,'offline');
  assert.equal(later.ccc.status,'offline');
  assert.equal(later.bbb.presence,'in_match');
});

test('batch13 spectate: public view contains no hidden hand card anywhere',async()=>{
  const h=harness(['host','guest','watcher']);
  const {roomId}=await startedRoom(h,'host',{guests:['guest']});
  // Deterministic fixture: every hand card is >=40 and every public
  // number in the view is <40 or a timestamp, so a whole-payload search
  // for hand cards is exact. The swap message names an exposed card and
  // must not leak either.
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  state.hands=[[40,41,42],[43,44,45],[46,47,48],[49,50,51]];
  state.exposed=[40,43,46,49];
  state.swap_preview={king:0,target:1,before:[40,43,46,49]};
  state.message='host بدّل ورقة 40 مع guest';
  state.phase='swapping';state.round=2;state.scores=[70,71,72,73];
  state.bids=[2,3,4,5];state.taken=[1,2,3,4];
  state.trick=[0,13,26,39];state.last_trick=[1,14,27,38];state.last_winner=2;
  state.presentation='';state.turnDueAt=h.now()+60000;state.revision=7;
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  await h.call('host','poll',{roomId});

  const writesBefore=totalWrites(h);
  const seen=await h.call('watcher','spectate',{roomId});
  assert.equal(seen.spectating,true);
  assert.equal(seen.pollAfterMs,3000);
  assert.equal(seen.room.status,'playing');
  assert.equal(seen.room.spectators,1);
  assert.deepEqual(seen.view.trick,[0,13,26,39]);
  assert.deepEqual(seen.view.bids,[2,3,4,5]);
  assert.deepEqual(seen.view.hand_counts,[3,3,3,3]);
  assert.equal(seen.view.hand,undefined);
  assert.equal(seen.view.exposed,undefined);
  assert.equal(seen.view.message,undefined);
  assert.equal(seen.room.chat,undefined);
  assert.ok(seen.room.players.every(p=>p.uid===undefined));
  const handCards=state.hands.flat();
  const payloadNumbers=new Set(numbersIn(seen));
  for(const card of handCards)assert.ok(!payloadNumbers.has(card),`hand card ${card} leaked`);
  assert.ok(!JSON.stringify(seen).includes('بدّل'));

  // Steady-state spectator polls: zero Firestore writes, and after the
  // admission block check, zero reads too.
  const readsBefore=h.api.diagnostics().quota.today.reads;
  h.advance(3000);
  const again=await h.call('watcher','spectate',{roomId});
  assert.equal(again.room.spectators,1);
  assert.equal(totalWrites(h),writesBefore);
  assert.equal(h.api.diagnostics().quota.today.reads,readsBefore);

  // Pure builder agrees and never mutates the state it reads.
  const built=spectatorView(roomOf(h,roomId),state,h.now(),1);
  for(const card of handCards)assert.ok(!new Set(numbersIn(built)).has(card));
});

test('batch13 spectate refusals: private, locked, waiting, member, kicked, blocked',async()=>{
  const h=harness(['host','watcher','kicked','blocker','blockedBy']);
  const priv=await startedRoom(h,'host',{isPublic:false});
  await assert.rejects(h.call('watcher','spectate',{roomId:priv.roomId}),/غير متاحة للمشاهدة/);
  await h.call('host','leave',{roomId:priv.roomId});

  const locked=await startedRoom(h,'host',{password:'secret1'});
  await assert.rejects(h.call('watcher','spectate',{roomId:locked.roomId}),/غير متاحة للمشاهدة/);
  await h.call('host','leave',{roomId:locked.roomId});

  const waiting=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await assert.rejects(h.call('watcher','spectate',{roomId:waiting.room._id}),/لم تبدأ المباراة/);
  await assert.rejects(h.call('host','spectate',{roomId:waiting.room._id}),/أنت لاعب/);
  await h.call('kicked','joinRoom',{code:waiting.room.code,password:''});
  await h.call('host','kick',{roomId:waiting.room._id,targetUid:'kicked'});
  await h.call('host','fillBots',{roomId:waiting.room._id});
  await h.call('host','start',{roomId:waiting.room._id});
  await h.call('host','poll',{roomId:waiting.room._id});
  await assert.rejects(h.call('kicked','spectate',{roomId:waiting.room._id}),/غير متاحة للمشاهدة/);
  await assert.rejects(h.call('host','spectate',{roomId:waiting.room._id}),/أنت لاعب/);

  // Block in either direction refuses admission.
  await h.call('blocker','block',{toUid:'host'});
  await assert.rejects(h.call('blocker','spectate',{roomId:waiting.room._id}),/غير متاحة للمشاهدة/);
  userOf(h,'host').blocked=[{uid:'blockedBy',name:'blockedBy',avatar:'avatar_1',at:NOON}];
  await assert.rejects(h.call('blockedBy','spectate',{roomId:waiting.room._id}),/غير متاحة للمشاهدة/);

  // A clean spectator is admitted and can leave cleanly.
  const seen=await h.call('watcher','spectate',{roomId:waiting.room._id});
  assert.equal(seen.room.spectators,1);
  assert.equal((await h.call('watcher','spectateLeave',{roomId:waiting.room._id})).status,'left');
  assert.equal((await h.call('watcher','spectateLeave',{roomId:waiting.room._id})).status,'left');
  h.advance(3000);
  assert.equal((await h.call('watcher','spectate',{roomId:waiting.room._id})).room.spectators,1);
});

test('batch13 spectate cap: 20 active spectators, leave and expiry free seats',async()=>{
  const watchers=Array.from({length:MAX_SPECTATORS+1},(_,i)=>'w'+i);
  const h=harness(['host',...watchers]);
  const {roomId}=await startedRoom(h,'host');
  for(let i=0;i<MAX_SPECTATORS;i++){
    const seen=await h.call('w'+i,'spectate',{roomId});
    assert.equal(seen.room.spectators,i+1);
  }
  await assert.rejects(h.call('w'+MAX_SPECTATORS,'spectate',{roomId}),/ممتلئة بالمشاهدين/);
  // An admitted spectator keeps polling while the room is full.
  h.advance(3000);
  assert.equal((await h.call('w0','spectate',{roomId})).room.spectators,MAX_SPECTATORS);
  await h.call('w1','spectateLeave',{roomId});
  assert.equal((await h.call('w'+MAX_SPECTATORS,'spectate',{roomId})).room.spectators,MAX_SPECTATORS);
  // Sessions that stop polling expire and free the whole audience.
  h.advance(16000);
  assert.equal((await h.call('w1','spectate',{roomId})).room.spectators,1);
});

test('batch13 spectateRooms: only public playing tables, caller filters applied',async()=>{
  const h=harness(['host','other','watcher','blocker']);
  const pub=await startedRoom(h,'host');
  await h.call('other','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const list=await h.call('watcher','spectateRooms');
  assert.deepEqual(list.items.map(item=>item.roomId),[pub.roomId]);
  assert.equal(list.items[0].hostName,'host');
  assert.equal(list.items[0].humans,1);
  assert.equal(list.items[0].spectators,0);
  assert.ok(list.items[0].players.every(p=>p.uid===undefined));
  // The host does not list their own table; a caller who blocked the
  // host does not list it either.
  assert.deepEqual((await h.call('host','spectateRooms')).items,[]);
  await h.call('blocker','block',{toUid:'host'});
  assert.deepEqual((await h.call('blocker','spectateRooms')).items,[]);
});

test('batch13 spectate finished: final scores and winner, still no hands',async()=>{
  const h=harness(['host','watcher']);
  const {roomId}=await startedRoom(h,'host');
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  const hostSeat=secret.matchParticipants.find(p=>p.uid==='host').index;
  state.scores=[10,20,30,40];state.scores[hostSeat]=61;
  state.winner=hostSeat;state.phase='round_end';state.presentation='';
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  const done=await h.call('host','poll',{roomId});
  assert.equal(done.room.status,'finished');
  const seen=await h.call('watcher','spectate',{roomId});
  assert.equal(seen.room.status,'finished');
  assert.equal(seen.view.winner,hostSeat);
  assert.equal(seen.view.scores[hostSeat],61);
  assert.equal(seen.view.hand,undefined);
  assert.equal(seen.view.exposed,undefined);
});
