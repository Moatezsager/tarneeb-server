'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,progressView}=require('../service');
const {normalizeEconomy,historyView,HISTORY_MAX}=require('../account-data');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Batch 20 table stickers. Same in-memory Firestore stand-in as batch12, plus serialized transactions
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
const economyOf=(h,uid)=>h.db.store.get(`users/${uid}`).economy;
const setEconomy=(h,uid,patch)=>Object.assign(h.db.store.get(`users/${uid}`).economy,patch);
const secretOf=(h,roomId)=>h.db.store.get(`roomSecrets/${roomId}`);
const roomOf=(h,roomId)=>h.db.store.get(`rooms/${roomId}`);
const seatOf=(h,roomId,uid)=>roomOf(h,roomId).players.find(p=>p.uid===uid).index;

async function startedRoom(h,uids,options={}){
  const [host,...guests]=uids;
  const created=await h.call(host,'createRoom',{mode:'FFA',target:options.target??31,
    difficulty:1,isPublic:true,password:'',...(options.pace?{pace:options.pace}:{})});
  const roomId=created.room._id;
  for(const guest of guests)await h.call(guest,'joinRoom',{code:created.room.code,password:''});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  return roomId;
}

// Batch 35 quick reactions: tap a player's avatar, effect lands on their
// seat for the whole room and spectators, memory only like stickers.
test('reaction reaches target room: sender reply, other member poll, zero writes',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const hostSeat=seatOf(h,roomId,'host'),guestSeat=seatOf(h,roomId,'guest');
  const writesBefore=h.db.writesTo('');
  const sent=await h.call('host','react',{roomId,fx:'blast',target:guestSeat});
  const mine=sent.room.reactions.find(r=>r.fx==='blast');
  assert.ok(mine,'sender reply carries the reaction');
  assert.equal(mine.seat,hostSeat);assert.equal(mine.target,guestSeat);assert.equal(mine.uid,'host');
  const seen=await h.call('guest','poll',{roomId});
  assert.ok(seen.room.reactions.some(r=>r.id===mine.id&&r.target===guestSeat),
    'the targeted player receives it on poll');
  assert.equal(h.db.writesTo(''),writesBefore,'a reaction writes nothing');
  assert.equal(roomOf(h,roomId).reactions,undefined,'never persisted on the room doc');
});

test('whitelist, target seat and membership are enforced',async()=>{
  const h=harness(['host','guest','outsider']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  const hostSeat=seatOf(h,roomId,'host'),guestSeat=seatOf(h,roomId,'guest');
  const empty=[0,1,2,3].find(s=>s!==hostSeat&&s!==guestSeat);
  await assert.rejects(h.call('host','react',{roomId,fx:'free text!',target:guestSeat}),/تفاعل غير معروف/);
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:guestSeat,text:'hi'}),/حقول غير مسموحة/);
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:hostSeat}),/لاعبًا آخر/);
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:empty}),/المقعد فارغ/);
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:9}),/مقعد غير صالح/);
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:'1'}),/مقعد غير صالح/);
  await assert.rejects(h.call('outsider','react',{roomId,fx:'hit',target:guestSeat}),/لأعضاء الغرفة فقط/);
  // Waiting-room reaction at a seated guest works before the match.
  const sent=await h.call('host','react',{roomId,fx:'clap',target:guestSeat});
  assert.ok(sent.room.reactions.some(r=>r.fx==='clap'&&r.target===guestSeat));
});

test('shared flood gate with stickers: 1.5s gap, 4 per 20s, then recovers',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const guestSeat=seatOf(h,roomId,'guest');
  await h.call('host','react',{roomId,fx:'hit',target:guestSeat});
  await assert.rejects(h.call('host','react',{roomId,fx:'hit',target:guestSeat}),/انتظر لحظة/);
  await assert.rejects(h.call('host','sticker',{roomId,sticker:'tamam'}),/انتظر لحظة/,
    'stickers and reactions share one gate');
  for(let i=0;i<3;i++){h.advance(1600);await h.call('host','react',{roomId,fx:'laugh',target:guestSeat});}
  h.advance(1600);
  await assert.rejects(h.call('host','react',{roomId,fx:'laugh',target:guestSeat}),/تفاعلات كثيرة/);
  h.advance(20000);
  const ok=await h.call('host','react',{roomId,fx:'ice',target:guestSeat});
  assert.ok(ok.room.reactions.some(r=>r.fx==='ice'));
});

test('spectator sees the reaction seats only: no uid anywhere',async()=>{
  const h=harness(['host','watcher']);
  const roomId=await startedRoom(h,['host']);
  const hostSeat=seatOf(h,roomId,'host');
  const botSeat=[0,1,2,3].find(s=>s!==hostSeat);
  await h.call('host','react',{roomId,fx:'aim',target:botSeat});
  const seen=await h.call('watcher','spectate',{roomId});
  assert.ok(seen.room.reactions.some(r=>r.fx==='aim'&&r.target===botSeat&&r.seat===hostSeat));
  for(const r of seen.room.reactions)assert.equal(r.uid,undefined);
  assert.ok(!JSON.stringify(seen).includes('"uid"'),'no uid field leaks to spectators');
});

test('reactions expire from replies after the TTL',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  await h.call('host','react',{roomId,fx:'hit',target:seatOf(h,roomId,'guest')});
  h.advance(8000);
  const seen=await h.call('host','poll',{roomId});
  assert.equal(seen.room.reactions.length,0);
});
