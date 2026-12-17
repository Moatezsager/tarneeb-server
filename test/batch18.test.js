'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,publicRoom}=require('../service');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Same in-memory Firestore stand-in as batch17 (serialized transactions,
// nested-field ordering). Batch 18: room invite code is the credential.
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
const create=(h,uid,extra={})=>h.call(uid,'createRoom',
  {mode:'FFA',target:61,difficulty:1,isPublic:true,password:'',...extra});
const rejectMsg=(p,message)=>assert.rejects(p,e=>e.message===message);
const CODE_FAIL='رمز الغرفة غير صحيح أو منتهٍ';
// A valid-format code that is not the room's code.
const wrongCode=code=>(code[0]==='Z'?'Y':'Z')+code.slice(1);
const totalWrites=h=>[...h.db.writes.values()].reduce((sum,n)=>sum+n,0);

test('batch18 code alone admits to locked and private rooms, password ignored',async()=>{
  const h=harness(['host','guest','third']);
  const lockedPrivate=await create(h,'host',{isPublic:false,password:'abcd'});
  assert.equal(lockedPrivate.room.locked,true);
  assert.equal(lockedPrivate.room.isPublic,false);
  // No password field at all.
  const joined=await h.call('guest','joinRoom',{code:lockedPrivate.room.code});
  assert.equal(joined.room._id,lockedPrivate.room._id);
  assert.equal(joined.room.code,lockedPrivate.room.code,'member reply carries the code');
  // A legacy client still sending a (wrong) password is admitted by code.
  const legacy=await h.call('third','joinRoom',{code:lockedPrivate.room.code,password:'wrong'});
  assert.equal(legacy.room.players.length,3);
  // Member rejoin by code keeps working.
  const rejoined=await h.call('host','joinRoom',{code:lockedPrivate.room.code});
  assert.equal(rejoined.room.code,lockedPrivate.room.code);
  assert.equal((await h.call('guest','poll',{roomId:lockedPrivate.room._id})).room.code,
    lockedPrivate.room.code,'member poll carries the code');
});

test('batch18 code normalization: spaces, dashes and lowercase',async()=>{
  const h=harness(['host','guest','third']);
  const created=await create(h,'host',{isPublic:false,password:'abcd'});
  const code=created.room.code;
  const messy=` ${code.slice(0,3).toLowerCase()} - ${code.slice(3).toLowerCase()} `;
  const joined=await h.call('guest','joinRoom',{code:messy});
  assert.equal(joined.room._id,created.room._id);
  const spaced=await h.call('third','joinRoom',{code:code.split('').join(' ').toLowerCase()});
  assert.equal(spaced.room.players.length,3);
});

test('batch18 wrong, malformed and expired codes share one message',async()=>{
  const h=harness(['host','guest']);
  const created=await create(h,'host',{isPublic:false});
  await rejectMsg(h.call('guest','joinRoom',{code:wrongCode(created.room.code)}),CODE_FAIL);
  await rejectMsg(h.call('guest','joinRoom',{code:'!!'}),CODE_FAIL);
  await rejectMsg(h.call('guest','joinRoom',{code:'ABC'}),CODE_FAIL);
  await rejectMsg(h.call('guest','joinRoom',{}),'أدخل رمز الغرفة');
  // Expired room: same message as a wrong code, nothing leaks.
  roomOf(h,created.room._id).expiresAt=Timestamp.fromMillis(h.now()-1);
  await rejectMsg(h.call('guest','joinRoom',{code:created.room.code}),CODE_FAIL);
});

test('batch18 distinct messages: full, started, blocked, kicked',async()=>{
  const h=harness(['host','ana','bob','cid','late','blocked','kicked']);
  const created=await create(h,'host');
  for(const guest of ['ana','bob','cid'])await h.call(guest,'joinRoom',{code:created.room.code});
  await rejectMsg(h.call('late','joinRoom',{code:created.room.code}),'الغرفة ممتلئة');
  await h.call('cid','leave',{roomId:created.room._id});
  await h.call('host','block',{toUid:'blocked'});
  await rejectMsg(h.call('blocked','joinRoom',{code:created.room.code}),'حظرك أحد أعضاء الغرفة');
  await h.call('kicked','joinRoom',{code:created.room.code});
  await h.call('host','kick',{roomId:created.room._id,targetUid:'kicked'});
  await rejectMsg(h.call('kicked','joinRoom',{code:created.room.code}),'طردك المضيف من هذه الغرفة');
  await h.call('host','fillBots',{roomId:created.room._id});
  await h.call('host','start',{roomId:created.room._id});
  await rejectMsg(h.call('late','joinRoom',{code:created.room.code}),'بدأت المباراة');
});

test('batch18 roomId join: public unlocked only, locked/private need the code',async()=>{
  const h=harness(['host','guest','third','fourth']);
  const open=await create(h,'host');
  const joined=await h.call('guest','joinRoom',{roomId:open.room._id});
  assert.equal(joined.room._id,open.room._id);
  assert.equal(joined.room.code,open.room.code,'joining makes the code visible');
  await h.call('host','leave',{roomId:open.room._id});
  await h.call('guest','leave',{roomId:open.room._id});

  const locked=await create(h,'host',{password:'abcd'});
  await rejectMsg(h.call('third','joinRoom',{roomId:locked.room._id}),
    'هذه الغرفة تحتاج رمز الدعوة');
  await h.call('third','joinRoom',{code:locked.room.code});
  await h.call('host','leave',{roomId:locked.room._id});
  await h.call('third','leave',{roomId:locked.room._id});

  const priv=await create(h,'host',{isPublic:false});
  await rejectMsg(h.call('fourth','joinRoom',{roomId:priv.room._id}),
    'هذه الغرفة تحتاج رمز الدعوة');
  await h.call('fourth','joinRoom',{code:priv.room.code});
});

test('batch18 listRooms and spectating never carry the code',async()=>{
  const h=harness(['host','lister','watcher']);
  const open=await create(h,'host');
  await h.call('host','leave',{roomId:open.room._id});
  const locked=await create(h,'host',{password:'abcd'});
  const listed=await h.call('lister','listRooms');
  for(const item of listed.items)assert(!('code' in item),'list item has no code');
  const lockedItem=listed.items.find(r=>r.hostName==='host'&&r.locked);
  assert.ok(lockedItem,'locked public room still listed');
  assert.equal(lockedItem._id,'','locked _id would leak the code (v3_<code>)');
  await h.call('host','leave',{roomId:locked.room._id});

  // publicRoom itself strips the code whatever the caller.
  const at=Timestamp.fromMillis(h.now());
  const view=publicRoom({code:'ABC234',status:'waiting',players:[],botSeats:[],
    createdAt:at,updatedAt:at,expiresAt:at});
  assert(!('code' in view));

  // Spectator payloads are built field by field and carry no code either.
  const table=await create(h,'host');
  await h.call('host','fillBots',{roomId:table.room._id});
  await h.call('host','start',{roomId:table.room._id});
  const seen=await h.call('watcher','spectate',{roomId:table.room._id});
  assert(!('code' in seen.room));
  const tables=await h.call('watcher','spectateRooms');
  for(const item of tables.items){assert(!('code' in item));assert(!('roomCode' in item));}
});

test('batch18 guessing: 8 failures cool down 5 minutes, zero Firestore writes',async()=>{
  const h=harness(['host','guesser']);
  const created=await create(h,'host',{isPublic:false,password:'abcd'});
  const writesBefore=totalWrites(h);
  for(let i=0;i<8;i++){
    // Mix nonexistent valid-format codes and malformed ones.
    const attempt=i%2?wrongCode(created.room.code):'!!';
    await rejectMsg(h.call('guesser','joinRoom',{code:attempt}),CODE_FAIL);
  }
  assert.equal(totalWrites(h),writesBefore,'counting guesses writes nothing');
  // Even the correct code is refused during the cooldown.
  await assert.rejects(h.call('guesser','joinRoom',{code:created.room.code}),
    e=>e.code==='resource-exhausted'&&e.message==='محاولات كثيرة؛ انتظر خمس دقائق');
  h.advance(4*60000);
  await assert.rejects(h.call('guesser','joinRoom',{code:created.room.code}),
    e=>e.code==='resource-exhausted','still cooling at 4 minutes');
  h.advance(61000);
  const joined=await h.call('guesser','joinRoom',{code:created.room.code});
  assert.equal(joined.room._id,created.room._id,'cooldown over after 5 minutes');
});

test('batch18 guessing: a successful code join resets the counter',async()=>{
  const h=harness(['host','guest']);
  const created=await create(h,'host',{isPublic:false});
  for(let i=0;i<7;i++)
    await rejectMsg(h.call('guest','joinRoom',{code:wrongCode(created.room.code)}),CODE_FAIL);
  h.advance(61000); // stay under the generic sensitive-op minute limit
  await h.call('guest','joinRoom',{code:created.room.code});
  await h.call('guest','leave',{roomId:created.room._id});
  // Seven more failures must not cool the player down: success reset it.
  for(let i=0;i<7;i++)
    await rejectMsg(h.call('guest','joinRoom',{code:wrongCode(created.room.code)}),CODE_FAIL);
  const rejoined=await h.call('guest','joinRoom',{code:created.room.code});
  assert.equal(rejoined.room._id,created.room._id);
});

test('batch18 guessing: failures older than 10 minutes stop counting',async()=>{
  const h=harness(['host','guest']);
  const created=await create(h,'host',{isPublic:false});
  for(let i=0;i<7;i++)
    await rejectMsg(h.call('guest','joinRoom',{code:wrongCode(created.room.code)}),CODE_FAIL);
  h.advance(10*60000+1000);
  await rejectMsg(h.call('guest','joinRoom',{code:wrongCode(created.room.code)}),CODE_FAIL);
  const joined=await h.call('guest','joinRoom',{code:created.room.code});
  assert.equal(joined.room._id,created.room._id,'old failures expired, no cooldown');
});
