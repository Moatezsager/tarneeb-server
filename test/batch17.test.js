'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');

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

const reject=(p,code)=>assert.rejects(p,e=>e.code===code);
const give=(h,uid,gold,owned=[])=>{const u=userOf(h,uid);u.economy.gold=gold;u.economy.owned=[...owned];};
async function buyEquip(h,uid,itemId){
  if(itemId!=='classic')await h.call(uid,'buyItem',{itemId});
  return h.call(uid,'equipItem',{itemId});
}
const create=(h,uid)=>h.call(uid,'createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});

test('batch17 catalog: six table sets, classic free, store reports equippedTable',async()=>{
  const h=harness(['aaa']);
  const store=await h.call('aaa','store');
  assert.deepEqual(store.items.filter(i=>i.kind==='table').map(i=>[i.id,i.name,i.price]),[
    ['classic','لبّاد النادي',0],['sahara','رمل الصحراء',150],
    ['mediterranean','بحر ليبيا',300],['tripoli_night','ليل طرابلس',500],
    ['marble','رخام أبيض',800],['royal_gold','ذهبي ملكي',1200]]);
  assert.equal(store.equippedTable,'classic','unset reads as classic');
  // Classic equips with no purchase and no gold; clearing the slot too.
  assert.equal((await h.call('aaa','equipItem',{itemId:'classic'})).equippedTable,'classic');
  assert.deepEqual((await h.call('aaa','store')).owned,[]);
  assert.equal((await h.call('aaa','equipItem',{itemId:'',slot:'table'})).equippedTable,'classic');
  await reject(h.call('aaa','equipItem',{itemId:'sahara',slot:'frame'}),'invalid-argument');
  assert.equal((await h.call('aaa','publicProfile',{uid:'aaa'})).profile.table,'');
});

test('batch17 purchase: gold deducted once under races and repeats, short balance refused',async()=>{
  const h=harness(['aaa']);
  await reject(h.call('aaa','equipItem',{itemId:'sahara'}),'permission-denied');
  give(h,'aaa',149);
  await reject(h.call('aaa','buyItem',{itemId:'sahara'}),'failed-precondition');
  assert.equal((await h.call('aaa','store')).gold,149,'refused purchase keeps the gold');
  give(h,'aaa',1000);
  const requestId=rid();
  await Promise.all([
    h.call('aaa','buyItem',{itemId:'sahara'},requestId),
    h.call('aaa','buyItem',{itemId:'sahara'},requestId),
    h.call('aaa','buyItem',{itemId:'sahara'}),
    h.call('aaa','buyItem',{itemId:'sahara'}),
  ]);
  let store=await h.call('aaa','store');
  assert.equal(store.gold,850,'exactly one 150 deduction');
  assert.deepEqual(store.owned,['sahara']);
  store=await h.call('aaa','equipItem',{itemId:'sahara'});
  assert.equal(store.equippedTable,'sahara');
  assert.equal((await h.call('aaa','publicProfile',{uid:'aaa'})).profile.table,'sahara');
  await reject(h.call('aaa','equipItem',{itemId:'marble'}),'permission-denied');
});

test('batch17 create/join: room wears the host set, joiner set never overrides it',async()=>{
  const h=harness(['host','guest','lister']);
  give(h,'host',1000);await buyEquip(h,'host','sahara');
  give(h,'guest',1000);await buyEquip(h,'guest','marble');
  const created=await create(h,'host');
  assert.equal(created.room.tableSkin,'sahara');
  assert.equal(created.room.players[0].table,'sahara');
  const joined=await h.call('guest','joinRoom',{code:created.room.code,password:''});
  assert.equal(joined.room.tableSkin,'sahara','host set applies to everyone');
  assert.equal(joined.room.players.find(p=>p.uid==='guest').table,'marble','own seat keeps own set');
  assert.equal((await h.call('guest','poll',{roomId:created.room._id})).room.tableSkin,'sahara');
  const listed=await h.call('lister','listRooms');
  assert.equal(listed.items.find(r=>r._id===created.room._id).tableSkin,'sahara');
});

test('batch17 quickMatch: created room wears creator set, joining keeps the room set',async()=>{
  const h=harness(['host','guest']);
  give(h,'host',1000);await buyEquip(h,'host','mediterranean');
  give(h,'guest',2000);await buyEquip(h,'guest','royal_gold');
  const settings={pace:'normal',difficulty:1,target:61};
  const created=await h.call('host','quickMatch',settings);
  assert.equal(created.quickMatch.matched,'created');
  assert.equal(created.room.tableSkin,'mediterranean');
  const joined=await h.call('guest','quickMatch',settings);
  assert.equal(joined.quickMatch.matched,'joined');
  assert.equal(joined.room._id,created.room._id);
  assert.equal(joined.room.tableSkin,'mediterranean');
});

test('batch17 waiting equip: host changes the room for everyone in one room write, guest does not',async()=>{
  const h=harness(['host','guest']);
  give(h,'host',2000);await buyEquip(h,'host','sahara');
  give(h,'guest',2000);await buyEquip(h,'guest','marble');
  const created=await create(h,'host');
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});

  // A non-host equip mirrors only their seat.
  await h.call('guest','buyItem',{itemId:'tripoli_night'});
  await h.call('guest','equipItem',{itemId:'tripoli_night'});
  assert.equal((await h.call('host','poll',{roomId})).room.tableSkin,'sahara');

  // The host equip rides the existing single room update.
  await h.call('host','buyItem',{itemId:'royal_gold'});
  const writesBefore=h.db.writesTo(`rooms/${roomId}`);
  await h.call('host','equipItem',{itemId:'royal_gold'});
  assert.equal(h.db.writesTo(`rooms/${roomId}`),writesBefore+1,'one room write');
  assert.equal(roomOf(h,roomId).tableSkin,'royal_gold');
  assert.equal((await h.call('guest','poll',{roomId})).room.tableSkin,'royal_gold');

  // Clearing back to classic re-skins the waiting room too.
  await h.call('host','equipItem',{itemId:'',slot:'table'});
  assert.equal((await h.call('guest','poll',{roomId})).room.tableSkin,'classic');
});

test('batch17 playing equip: room look is frozen, seat and profile move, spectator sees room set',async()=>{
  const h=harness(['host','guest','watcher']);
  give(h,'host',2000);await buyEquip(h,'host','sahara');
  const {roomId}=await startedRoom(h,'host',{guests:['guest']});
  assert.equal((await h.call('guest','poll',{roomId})).room.tableSkin,'sahara');

  await h.call('host','buyItem',{itemId:'marble'});
  const store=await h.call('host','equipItem',{itemId:'marble'});
  assert.equal(store.equippedTable,'marble');
  const polled=await h.call('guest','poll',{roomId});
  assert.equal(polled.room.status,'playing');
  assert.equal(polled.room.tableSkin,'sahara','no mid-match re-skin');
  assert.equal(polled.room.players.find(p=>p.uid==='host').table,'marble','seat carries the new set');

  const seen=await h.call('watcher','spectate',{roomId});
  assert.equal(seen.room.tableSkin,'sahara');
  assert.equal(seen.room.seats.find(s=>s.human&&s.name==='host').table,'marble');
  const tables=await h.call('watcher','spectateRooms');
  assert.equal(tables.items.find(r=>r.roomId===roomId).tableSkin,'sahara');
});

test('batch17 host leaves waiting: room re-skins to the new host set (or classic)',async()=>{
  const h=harness(['host','guest']);
  give(h,'host',1000);await buyEquip(h,'host','sahara');
  give(h,'guest',1000);await buyEquip(h,'guest','mediterranean');
  const created=await create(h,'host');
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  await h.call('host','leave',{roomId:created.room._id});
  const polled=await h.call('guest','poll',{roomId:created.room._id});
  assert.equal(polled.room.hostId,'guest');
  assert.equal(polled.room.tableSkin,'mediterranean');

  const bare=harness(['host','guest']);
  give(bare,'host',1000);await buyEquip(bare,'host','marble');
  const room=await create(bare,'host');
  await bare.call('guest','joinRoom',{code:room.room.code,password:''});
  await bare.call('host','leave',{roomId:room.room._id});
  assert.equal((await bare.call('guest','poll',{roomId:room.room._id})).room.tableSkin,'classic');
});

test('batch17 poll leader transfer: waiting re-skins, playing keeps the room set',async()=>{
  const waiting=harness(['host','guest']);
  give(waiting,'host',1000);await buyEquip(waiting,'host','sahara');
  give(waiting,'guest',1000);await buyEquip(waiting,'guest','tripoli_night');
  const created=await create(waiting,'host');
  await waiting.call('guest','joinRoom',{code:created.room.code,password:''});
  waiting.advance(46000); // host silent past the disconnect threshold
  const polled=await waiting.call('guest','poll',{roomId:created.room._id});
  assert.equal(polled.room.hostId,'guest');
  assert.equal(polled.room.tableSkin,'tripoli_night');

  const playing=harness(['host','guest']);
  give(playing,'host',1000);await buyEquip(playing,'host','sahara');
  give(playing,'guest',1000);await buyEquip(playing,'guest','marble');
  const {roomId}=await startedRoom(playing,'host',{guests:['guest']});
  playing.advance(46000);
  const live=await playing.call('guest','poll',{roomId});
  assert.equal(live.room.hostId,'guest','leadership still transfers mid-match');
  assert.equal(live.room.tableSkin,'sahara','but the playing table keeps its look');
});

test('batch17 legacy room: missing or invalid tableSkin reads classic everywhere',async()=>{
  const h=harness(['host','guest','lister']);
  give(h,'host',1000);await buyEquip(h,'host','sahara');
  const created=await create(h,'host');
  const roomId=created.room._id;
  delete roomOf(h,roomId).tableSkin; // pre-batch17 room document
  const joined=await h.call('guest','joinRoom',{code:created.room.code,password:''});
  assert.equal(joined.room.tableSkin,'classic');
  const listed=await h.call('lister','listRooms');
  assert.equal(listed.items.find(r=>r._id===roomId).tableSkin,'classic');
  roomOf(h,roomId).tableSkin='emerald'; // a frame id is not a table set
  assert.equal((await h.call('guest','poll',{roomId})).room.tableSkin,'classic');
  // Re-equipping the set the seat already carries repairs the room field.
  await h.call('host','equipItem',{itemId:'sahara'});
  assert.equal(roomOf(h,roomId).tableSkin,'sahara');
  assert.equal((await h.call('guest','poll',{roomId})).room.tableSkin,'sahara');
});

// Drive a started room to a finished match for the host seat (batch3 shape).
async function finishMatch(h,roomId,host){
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  const seat=roomOf(h,roomId).players.find(p=>p.uid===host).index;
  Object.assign(state,{round:2,phase:'collecting',presentation:'',bids:[11,0,2,3],
    taken:[0,0,0,0],tricks:10,lead:seat,trick:[13,14,15,16]});
  [state.bids[0],state.bids[seat]]=[state.bids[seat],state.bids[0]];
  state.taken[seat]=10;state.trick[seat]=25;
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  h.advance(16000);
  const done=await h.call(host,'poll',{roomId});
  assert.equal(done.room.status,'finished');
  return done;
}

test('batch17 rematch: finished equip does not re-skin until the new match wears host set',async()=>{
  const h=harness(['host','guest']);
  give(h,'host',2000);await buyEquip(h,'host','sahara');
  const {roomId}=await startedRoom(h,'host',{guests:['guest']});
  await finishMatch(h,roomId,'host');
  await h.call('host','buyItem',{itemId:'marble'});
  await h.call('host','equipItem',{itemId:'marble'});
  const finished=await h.call('guest','poll',{roomId});
  assert.equal(finished.room.status,'finished');
  assert.equal(finished.room.tableSkin,'sahara','finished room keeps its look');
  await h.call('guest','rematchVote',{roomId,accept:true});
  const started=await h.call('host','rematchVote',{roomId,accept:true});
  assert.equal(started.room.status,'playing');
  assert.equal(started.room.tableSkin,'marble','rematch wears the current host set');
});

test('batch17 rematch host change: declining host hands the new match the voter set',async()=>{
  const h=harness(['host','guest']);
  give(h,'host',1000);await buyEquip(h,'host','sahara');
  give(h,'guest',1000);await buyEquip(h,'guest','mediterranean');
  const {roomId}=await startedRoom(h,'host',{guests:['guest']});
  await finishMatch(h,roomId,'host');
  await h.call('guest','rematchVote',{roomId,accept:true});
  await h.call('host','rematchVote',{roomId,accept:false});
  const polled=await h.call('guest','poll',{roomId});
  assert.equal(polled.room.status,'playing');
  assert.equal(polled.room.hostId,'guest');
  assert.equal(polled.room.tableSkin,'mediterranean');
});
