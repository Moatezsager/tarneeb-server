'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,publicRoom}=require('../service');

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
// Drive a started room to a finished match for the host seat, the same
// fixture shape as the gold-reward integration test.
async function finishMatch(h,roomId,host){
  const secret=h.db.store.get(`roomSecrets/${roomId}`),state=JSON.parse(secret.state);
  const room=h.db.store.get(`rooms/${roomId}`),seat=room.players.find(p=>p.uid===host).index;
  Object.assign(state,{round:2,phase:'collecting',presentation:'',bids:[11,0,2,3],
    taken:[0,0,0,0],tricks:10,lead:seat,trick:[13,14,15,16]});
  [state.bids[0],state.bids[seat]]=[state.bids[seat],state.bids[0]];
  state.taken[seat]=10;state.trick[seat]=25;
  secret.state=JSON.stringify(state);
  h.advance(16000);
  const done=await h.call(host,'poll',{roomId});
  assert.equal(done.room.status,'finished');
  assert.equal(done.view.winner,seat);
  return done;
}
async function startedRoom(h,host,guest){
  const created=await h.call(host,'createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  if(guest)await h.call(guest,'joinRoom',{code:created.room.code,password:''});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  return {roomId,code:created.room.code};
}

test('publicRoom strips membership, kick and rematch internals',()=>{
  const at=Timestamp.fromMillis(0);
  const room=publicRoom({status:'waiting',players:[{uid:'h'}],botSeats:[],memberUids:['h'],
    kickedUids:['x'],rematchVotes:['h'],rematchUntil:5,createdAt:at,updatedAt:at,expiresAt:at});
  for(const field of ['memberUids','kickedUids','rematchVotes','rematchUntil'])assert(!(field in room),field);
});

test('non-friends get no searchId or exact last-seen; friends and self do',async()=>{
  const h=harness(['ana','bob','cid']);
  h.db.store.get('users/ana').contacts=[{uid:'bob',name:'bob',avatar:'avatar_1',searchId:'LY-BOB',country:'LY',createdAt:1}];
  h.db.store.set('searchIds/LY-BOB',{uid:'bob'});
  const stranger=await h.call('cid','publicProfile',{uid:'bob'});
  assert.equal(stranger.relationship,'none');
  assert(!('searchId' in stranger.profile));assert(!('lastSeenAt' in stranger.profile));
  assert.equal(stranger.profile.status,'online');
  const friend=await h.call('ana','publicProfile',{uid:'bob'});
  assert.equal(friend.relationship,'friends');
  assert.equal(friend.profile.searchId,'LY-BOB');assert.equal(friend.profile.lastSeenAt,900000);
  const self=await h.call('bob','publicProfile',{uid:'bob'});
  assert.equal(self.profile.searchId,'LY-BOB');assert.equal(self.profile.lastSeenAt,900000);
  const found=await h.call('cid','search',{searchId:'LY-BOB'});
  assert.equal(found.profile.uid,'bob');assert(!('searchId' in found.profile));assert(!('lastSeenAt' in found.profile));
  const listed=await h.call('cid','listRooms');
  assert(Array.isArray(listed.items));
});

test('block hides profile/search, stops requests and invites, bars the blocker room, list stays private',async()=>{
  const h=harness(['host','guest','third']);
  h.db.store.get('users/host').contacts=[{uid:'guest',name:'guest',avatar:'avatar_1',searchId:'LY-GUEST',country:'LY',createdAt:1}];
  h.db.store.get('users/guest').contacts=[{uid:'host',name:'host',avatar:'avatar_1',searchId:'LY-HOST',country:'LY',createdAt:1}];
  h.db.store.set('searchIds/LY-HOST',{uid:'host'});
  assert.deepEqual(await h.call('host','block',{toUid:'guest'}),{status:'blocked'});
  assert.deepEqual(await h.call('host','block',{toUid:'guest'}),{status:'blocked'},'block is idempotent');
  await reject(h.call('host','block',{toUid:'host'}),'invalid-argument');
  // Friendship ended both ways; list visible to owner only.
  assert.equal(h.db.store.get('users/host').contacts.length,0);
  assert.equal(h.db.store.get('users/guest').contacts.length,0);
  assert.deepEqual((await h.call('host','blockedList')).items.map(i=>i.uid),['guest']);
  assert.deepEqual((await h.call('guest','blockedList')).items,[]);
  assert(!('blocked' in (await h.call('host','ownProfile')).profile));
  await reject(h.call('guest','publicProfile',{uid:'host'}),'permission-denied');
  assert.equal((await h.call('guest','search',{searchId:'LY-HOST'})).profile,null);
  await assert.rejects(h.call('guest','requestFriend',{toUid:'host'}),e=>e.message==='لا يمكنك إرسال طلب لهذا اللاعب');
  const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  await assert.rejects(h.call('host','invite',{roomId:created.room._id,toUid:'guest'}),e=>e.message==='الدعوة غير متاحة');
  await assert.rejects(h.call('guest','joinRoom',{code:created.room.code,password:''}),e=>e.message==='لا يمكنك دخول هذه الغرفة');
  assert.deepEqual(await h.call('host','unblock',{toUid:'guest'}),{status:'unblocked'});
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  // Joiner who blocked a seated member cannot enter either (own list, no extra read).
  await h.call('third','block',{toUid:'guest'});
  await assert.rejects(h.call('third','joinRoom',{code:created.room.code,password:''}),e=>e.message==='لا يمكنك دخول هذه الغرفة');
  await h.call('third','unblock',{toUid:'guest'});
  await h.call('third','joinRoom',{code:created.room.code,password:''});
});

test('host kick works before play, bars rejoin, explains on poll, and is refused mid-match',async()=>{
  const h=harness(['host','guest','third']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  await h.call('third','joinRoom',{code:created.room.code,password:''});
  await reject(h.call('guest','kick',{roomId,targetUid:'third'}),'permission-denied');
  await reject(h.call('host','kick',{roomId,targetUid:'host'}),'invalid-argument');
  await reject(h.call('host','kick',{roomId,targetUid:'nobody'}),'failed-precondition');
  const after=await h.call('host','kick',{roomId,targetUid:'guest'});
  assert.deepEqual(after.room.players.map(p=>p.uid).sort(),['host','third']);
  assert(!('kickedUids' in after.room));
  await assert.rejects(h.call('guest','poll',{roomId}),e=>e.message==='طردك المضيف من الغرفة');
  await assert.rejects(h.call('guest','joinRoom',{code:created.room.code,password:''}),e=>e.message==='طردك المضيف من هذه الغرفة');
  await h.call('host','fillBots',{roomId});
  await h.call('host','start',{roomId});
  await assert.rejects(h.call('host','kick',{roomId,targetUid:'third'}),
    e=>e.code==='failed-precondition'&&e.message==='لا يمكن الطرد أثناء اللعب؛ انتظر نهاية المباراة');
});

test('rematch: votes start a new match in the same room, rewards paid once',async()=>{
  const h=harness(['host','guest']);
  const {roomId}=await startedRoom(h,'host','guest');
  const done=await finishMatch(h,roomId,'host');
  assert.deepEqual(done.room.rematchVotes,[]);
  assert.equal(done.room.rematchOpen,true);
  assert.equal(done.room.rematchUntil,h.now()+120000);
  assert.deepEqual(done.view.hand,[]);
  assert.equal((await h.call('host','store')).gold,20);
  assert.equal((await h.call('guest','store')).gold,5);
  const voted=await h.call('guest','rematchVote',{roomId,accept:true});
  assert.equal(voted.room.status,'finished');
  assert.deepEqual(voted.room.rematchVotes,['guest']);
  const started=await h.call('host','rematchVote',{roomId,accept:true});
  assert.equal(started.room.status,'playing');
  assert.equal(started.room.target,31);
  assert.equal(started.room.players.length,2);
  assert.equal(started.room.botSeats.length,2);
  assert.equal(started.view.winner,-1);
  assert(!('rematchVotes' in started.room));
  assert.equal((await h.call('host','store')).gold,20,'no double reward for the finished match');
  assert.equal((await h.call('guest','store')).gold,5);
  await reject(h.call('host','rematchVote',{roomId,accept:true}),'failed-precondition');
});

test('rematch: decline and leave free the seat for a bot and unblock the voters',async()=>{
  const h=harness(['host','guest']);
  const {roomId}=await startedRoom(h,'host','guest');
  await finishMatch(h,roomId,'host');
  await h.call('guest','rematchVote',{roomId,accept:true});
  assert.deepEqual(await h.call('host','rematchVote',{roomId,accept:false}),{status:'declined'});
  const polled=await h.call('guest','poll',{roomId});
  assert.equal(polled.room.status,'playing','remaining voter starts without the decliner');
  assert.deepEqual(polled.room.players.map(p=>p.uid),['guest']);
  assert.equal(polled.room.botSeats.length,3);
  assert.equal(polled.room.hostId,'guest');
});

test('rematch: deadline prunes silent seats; late votes are refused; creating elsewhere detaches',async()=>{
  const h=harness(['host','guest','solo']);
  const {roomId}=await startedRoom(h,'host','guest');
  await finishMatch(h,roomId,'host');
  await h.call('host','rematchVote',{roomId,accept:true});
  h.advance(121000);
  assert.deepEqual(await h.call('guest','poll',{roomId}),{status:'left'},'silent seat pruned at deadline');
  const polled=await h.call('host','poll',{roomId});
  assert.equal(polled.room.status,'playing');
  assert.deepEqual(polled.room.players.map(p=>p.uid),['host']);
  // Solo finished room: late vote refused, then createRoom works (old-client flow).
  const solo=await startedRoom(h,'solo',null);
  await finishMatch(h,solo.roomId,'solo');
  h.advance(121000);
  await assert.rejects(h.call('solo','rematchVote',{roomId:solo.roomId,accept:true}),
    e=>e.message==='انتهت مهلة إعادة المباراة');
  const created=await h.call('solo','createRoom',{mode:'FFA',target:61,difficulty:2,isPublic:false,password:''});
  assert.equal(created.room.status,'waiting');
  assert(!h.db.store.has(`rooms/${solo.roomId}`),'empty finished room removed on detach');
});

test('deleteAccount needs the exact confirm, queues once, locks the account, spares admins',async()=>{
  const h=harness(['leaver','boss'],{adminUids:new Set(['boss'])});
  await reject(h.call('leaver','deleteAccount',{}),'invalid-argument');
  await reject(h.call('leaver','deleteAccount',{confirm:'yes'}),'invalid-argument');
  await reject(h.call('boss','deleteAccount',{confirm:'DELETE'}),'permission-denied');
  assert.deepEqual(await h.call('leaver','deleteAccount',{confirm:'DELETE'}),{status:'deleting',state:'pending'});
  assert.equal(h.db.store.get('users/leaver').deleting,true);
  assert.equal(h.db.store.get('accountDeletions/leaver').state,'pending');
  assert.deepEqual(await h.call('leaver','deleteAccount',{confirm:'DELETE'}),{status:'deleting',state:'pending'},'retry is idempotent');
  await reject(h.call('leaver','store'),'permission-denied');
  await reject(h.call('leaver','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''}),'permission-denied');
});

// --- Firebase emulator integration (skipped without it) ---
const enabled=['127.0.0.1:18881','[::1]:18881'].includes(process.env.FIRESTORE_EMULATOR_HOST);
const authEnabled=enabled&&['127.0.0.1:18882','[::1]:18882','localhost:18882'].includes(process.env.FIREBASE_AUTH_EMULATOR_HOST);
let app,db,auth,api,now=Date.now();
const ecall=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
before(async()=>{
  if(!enabled)return;
  const {initializeApp}=require('firebase-admin/app');
  const {getFirestore}=require('firebase-admin/firestore');
  const {getAuth}=require('firebase-admin/auth');
  app=initializeApp({projectId:'demo-tarneeb-secure'},'batch3');
  db=getFirestore(app);auth=getAuth(app);
  api=createService(db,()=>now);
});
after(async()=>{
  if(db)await db.terminate();
  if(app)await require('firebase-admin/app').deleteApp(app);
});
async function eprofile(uid){await ecall(uid,'profile',{name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',complete:true});}
async function efinish(roomId,host){
  const secretRef=db.doc(`roomSecrets/${roomId}`);
  const room=(await db.doc(`rooms/${roomId}`).get()).data();
  const seat=room.players.find(p=>p.uid===host).index;
  const state=JSON.parse((await secretRef.get()).data().state);
  Object.assign(state,{round:2,phase:'collecting',presentation:'',bids:[11,0,2,3],
    taken:[0,0,0,0],tricks:10,lead:seat,trick:[13,14,15,16]});
  [state.bids[0],state.bids[seat]]=[state.bids[seat],state.bids[0]];
  state.taken[seat]=10;state.trick[seat]=25;
  await secretRef.update({state:JSON.stringify(state)});
  now+=16000;
  const done=await ecall(host,'poll',{roomId});
  assert.equal(done.room.status,'finished');
  return done;
}
async function estarted(host,guest){
  const created=await ecall(host,'createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  if(guest)await ecall(guest,'joinRoom',{code:created.room.code,password:''});
  await ecall(host,'fillBots',{roomId:created.room._id});
  await ecall(host,'start',{roomId:created.room._id});
  return created;
}

test('emulator: rematch, kick and block hold under real transactions',{skip:!enabled},async()=>{
  for(const uid of ['b3-host','b3-guest','b3-third'])await eprofile(uid);
  // Kick + block in a waiting room.
  const created=await ecall('b3-host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await ecall('b3-guest','joinRoom',{code:created.room.code,password:''});
  await ecall('b3-host','kick',{roomId,targetUid:'b3-guest'});
  await assert.rejects(ecall('b3-guest','poll',{roomId}),e=>e.message==='طردك المضيف من الغرفة');
  await reject(ecall('b3-guest','joinRoom',{code:created.room.code,password:''}),'permission-denied');
  await ecall('b3-host','block',{toUid:'b3-third'});
  await reject(ecall('b3-third','joinRoom',{code:created.room.code,password:''}),'permission-denied');
  assert.deepEqual((await ecall('b3-host','blockedList')).items.map(i=>i.uid),['b3-third']);
  assert.deepEqual((await ecall('b3-third','blockedList')).items,[]);
  await ecall('b3-host','leave',{roomId});
  // Rematch with a guest who instead creates a new room (old-client flow):
  // detach completes the host vote and the new match starts solo.
  await ecall('b3-host','unblock',{toUid:'b3-third'});
  const match=await estarted('b3-host','b3-third');
  await efinish(match.room._id,'b3-host');
  const goldBefore=(await ecall('b3-host','store')).gold;
  await ecall('b3-host','rematchVote',{roomId:match.room._id,accept:true});
  const elsewhere=await ecall('b3-third','createRoom',{mode:'FFA',target:61,difficulty:0,isPublic:true,password:''});
  assert.equal(elsewhere.room.status,'waiting');
  const polled=await ecall('b3-host','poll',{roomId:match.room._id});
  assert.equal(polled.room.status,'playing','detach completed the rematch vote');
  assert.deepEqual(polled.room.players.map(p=>p.uid),['b3-host']);
  assert.equal((await ecall('b3-host','store')).gold,goldBefore,'reward paid once');
  await ecall('b3-host','leave',{roomId:match.room._id});
  await ecall('b3-third','leave',{roomId:elsewhere.room._id});
});

test('emulator: self deletion detaches rooms and friends, deletes Auth, spares the peer',{skip:!authEnabled},async()=>{
  const {processDeletion}=require('../account-deletion');
  for(const uid of ['b3-leaver','b3-peer']){
    await auth.createUser({uid}).catch(e=>{if(e.code!=='auth/uid-already-exists')throw e;});
    await eprofile(uid);
  }
  await ecall('b3-leaver','requestFriend',{toUid:'b3-peer'});
  await ecall('b3-peer','answerFriend',{fromUid:'b3-leaver',accept:true});
  const match=await estarted('b3-leaver','b3-peer');
  await efinish(match.room._id,'b3-leaver');
  assert.deepEqual(await ecall('b3-leaver','deleteAccount',{confirm:'DELETE'}),{status:'deleting',state:'pending'});
  const job=db.doc('accountDeletions/b3-leaver');
  assert.equal(await processDeletion(db,auth,job,api.invalidateRoom),true);
  assert(!(await db.doc('users/b3-leaver').get()).exists);
  await assert.rejects(auth.getUser('b3-leaver'),e=>e.code==='auth/user-not-found');
  assert.equal((await job.get()).data().state,'completed');
  // Finished room survives for the peer, who can still rematch solo.
  const room=(await db.doc(`rooms/${match.room._id}`).get()).data();
  assert.equal(room.status,'finished');
  assert.deepEqual(room.memberUids,['b3-peer']);
  const peer=(await db.doc('users/b3-peer').get()).data();
  assert(!peer.contacts.some(f=>f.uid==='b3-leaver'));
  const started=await ecall('b3-peer','rematchVote',{roomId:match.room._id,accept:true});
  assert.equal(started.room.status,'playing');
  await ecall('b3-peer','leave',{roomId:match.room._id});
});
