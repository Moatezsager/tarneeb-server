'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');
const {createAdmin}=require('../admin');
const {maskProfanity,containsProfanity}=require('../profanity');

const rid=()=>randomBytes(16).toString('hex');
const reject=(p,code)=>assert.rejects(p,e=>e.code===code);

// Same minimal in-memory Firestore stand-in as batch6.test.js, plus a
// users/ read counter so block-check cost is measured, not guessed.
function fakeDb(){
  const store=new Map();
  const reads={users:0};
  const clone=value=>{
    if(value instanceof Timestamp)return value;
    if(Array.isArray(value))return value.map(clone);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)]));
    return value;
  };
  const snapshot=path=>({exists:store.has(path),id:path.split('/').at(-1),ref:doc(path),
    data:()=>store.has(path)?clone(store.get(path)):undefined});
  const count=path=>{if(path.startsWith('users/')&&path.split('/').length===2)reads.users++;};
  function doc(path){
    return {id:path.split('/').at(-1),path,parent:{id:path.split('/').at(-2)},
      async get(){count(path);return snapshot(path);},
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
    get:target=>{if(target.path)count(target.path);return target.path?Promise.resolve(snapshot(target.path)):target.get();},
    getAll:async(...refs)=>refs.map(ref=>{count(ref.path);return snapshot(ref.path);}),
    set:(ref,data,options)=>{store.set(ref.path,options?.merge?{...store.get(ref.path),...clone(data)}:clone(data));},
    create:(ref,data)=>{if(store.has(ref.path))throw Error('already exists');store.set(ref.path,clone(data));},
    update:(ref,data)=>{store.set(ref.path,{...store.get(ref.path),...clone(data)});},
    delete:ref=>{store.delete(ref.path);},
  };
  return {store,reads,doc,collection:name=>query(name),runTransaction:fn=>fn(tx),
    getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path))};
}
function seedUser(db,uid,extra={}){
  db.store.set(`users/${uid}`,{uid,name:uid,age:25,gender:'male',country:'LY',avatar:'avatar_1',
    searchId:'LY-'+uid.toUpperCase(),contacts:[],profileComplete:true,status:'online',lastSeen:Timestamp.fromMillis(900000),
    economy:{gold:0,owned:[],points:0,wins:0,games:0},...extra});
}
function harness(uids,options){
  const db=fakeDb();for(const uid of uids)seedUser(db,uid);
  const published=[];
  let now=1000000;
  const api=createService(db,()=>now,{publish:(uid,event)=>published.push([uid,event])},options);
  const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
  return {db,call,published,advance:ms=>{now+=ms;},now:()=>now};
}
const reportsIn=db=>[...db.store.entries()].filter(([path])=>path.startsWith('reports/'));
// Same finished-match fixture shape as batch3.test.js.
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

// Batch 7: chat and room safety. Reports for admin review, a profanity
// filter (chat masked, names rejected), rematch-window chat, and block
// checks against every seated member on join and quick match.

test('profanity filter masks Arabic/Libyan and English abuse, including evasions',()=>{
  const abusive=['يا كلب','الكلب','كلبك','كَلب','كللللب','كـلب','شرموطة','قحبه','احمق','أحمق',
    'يا حمار','منيوك','يلعنك','ابن الكلب','كس','زب','خول','f.u.c.k','f u c k','fuuuck','sh1t',
    'Fuck','bitch','shitty','fucking','f-uck','ك ل ب','f uck','sharmuta','kalb123','fuck you'];
  for(const text of abusive)assert.equal(containsProfanity(text),true,text);
  assert.equal(maskProfanity('يا كلب العب'),'يا *** العب');
  assert.equal(maskProfanity('f.u.c.k off'),'*.*.*.* off');
});

test('profanity filter leaves innocent Arabic and English untouched',()=>{
  const innocent=['كسكسي','زبدة','زبيب','خولة','دخول','مكسور','عكس','كسوف','طالب مجتهد',
    'سالم وعمر','خالد وعلي','لعبة طرنيب حلوة','مرحبا بالجميع','class','Scunthorpe','shiitake',
    'cocktail','pussycat','hello world','a b c','well-known','mother-in-law','I am happy',
    'pass the card','assassin creed','لعبت كويس يا بطل'];
  for(const text of innocent){
    assert.equal(containsProfanity(text),false,text);
    assert.equal(maskProfanity(text),text,text);
  }
});

test('report stores one reviewable report, never notifies or punishes the target',async()=>{
  const h=harness(['reporter','target']);
  const before=JSON.stringify(h.db.store.get('users/target'));
  assert.deepEqual(await h.call('reporter','report',{toUid:'target',reason:'abuse',note:'  شتم في الدردشة\nمرارًا  '}),
    {reported:true});
  const stored=reportsIn(h.db);
  assert.equal(stored.length,1);
  const report=stored[0][1];
  assert.equal(report.fromUid,'reporter');assert.equal(report.toUid,'target');
  assert.equal(report.reason,'abuse');assert.equal(report.status,'open');
  assert.equal(report.note,'شتم في الدردشة مرارًا','note is sanitized to one line');
  assert.equal(h.published.length,0,'reported player is never notified');
  assert.equal(JSON.stringify(h.db.store.get('users/target')),before,'no automatic penalty or mark');
  // Same reporter/target/reason within 24h deduplicates silently.
  assert.deepEqual(await h.call('reporter','report',{toUid:'target',reason:'abuse'}),{reported:true});
  assert.equal(reportsIn(h.db).length,1,'duplicate is not stored again');
  // A different reason is a different report.
  await h.call('reporter','report',{toUid:'target',reason:'cheating'});
  assert.equal(reportsIn(h.db).length,2);
  // After 24h the same report may be filed again.
  h.advance(24*3600000+1);
  await h.call('reporter','report',{toUid:'target',reason:'abuse'});
  assert.equal(reportsIn(h.db).length,3);
});

test('report refuses self, ghosts, bad reasons and long notes; daily cap holds',async()=>{
  const targets=Array.from({length:11},(_,i)=>'t'+i);
  const h=harness(['reporter',...targets]);
  await reject(h.call('reporter','report',{toUid:'reporter',reason:'abuse'}),'invalid-argument');
  await reject(h.call('reporter','report',{toUid:'ghost',reason:'abuse'}),'not-found');
  await reject(h.call('reporter','report',{toUid:'botSeat1',reason:'abuse'}),'not-found');
  await reject(h.call('reporter','report',{toUid:'t0',reason:'rude'}),'invalid-argument');
  await reject(h.call('reporter','report',{toUid:'t0',reason:'abuse',note:'x'.repeat(201)}),'invalid-argument');
  await reject(h.call('reporter','report',{toUid:'t0',reason:'abuse',roomId:'x'}),'invalid-argument');
  h.advance(61000); // leave the 12/min sensitive-op window behind
  for(let i=0;i<10;i++)await h.call('reporter','report',{toUid:'t'+i,reason:'spam'});
  await reject(h.call('reporter','report',{toUid:'t10',reason:'spam'}),'resource-exhausted');
  assert.equal(reportsIn(h.db).length,10);
  h.advance(24*3600000+1);
  assert.deepEqual(await h.call('reporter','report',{toUid:'t10',reason:'spam'}),{reported:true},
    'cap resets the next day');
});

test('admin lists reports and resolves them with an audit row',async()=>{
  const h=harness(['reporter','target']);
  await h.call('reporter','report',{toUid:'target',reason:'abuse',note:'note text'});
  const admin=createAdmin(h.db,{},new Set(['owner']));
  const {items}=await admin('owner','reports',{cursor:''});
  assert.equal(items.length,1);
  assert.equal(items[0].fromUid,'reporter');assert.equal(items[0].toUid,'target');
  assert.equal(items[0].reason,'abuse');assert.equal(items[0].note,'note text');
  assert.equal(items[0].status,'open');
  await assert.rejects(admin('reporter','reports',{cursor:''}),e=>e.code==='permission-denied');
  await assert.rejects(admin('owner','resolveReport',{reportId:items[0].id,status:'banned'}),
    e=>e.code==='invalid-argument');
  assert.deepEqual(await admin('owner','resolveReport',{reportId:items[0].id,status:'actioned'}),
    {status:'actioned'});
  const stored=h.db.store.get(`reports/${items[0].id}`);
  assert.equal(stored.status,'actioned');assert.equal(stored.resolvedBy,'owner');
  const audit=[...h.db.store.values()].filter(v=>v.action==='resolveReport');
  assert.equal(audit.length,1,'resolution is audited');
  await assert.rejects(admin('owner','resolveReport',{reportId:'missing',status:'closed'}),
    e=>e.code==='not-found');
});

test('chat masks profanity, keeps innocent text, and flood limit binds bursts',async()=>{
  const h=harness(['host','guest']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  await h.call('guest','joinRoom',{code:created.room.code,password:''});
  const masked=await h.call('host','chat',{roomId,text:'يا كلب العب كويس'});
  assert.equal(masked.room.chat.at(-1).text,'يا *** العب كويس');
  h.advance(3100);
  const clean=await h.call('host','chat',{roomId,text:'كسكسي بعد اللعبة؟'});
  assert.equal(clean.room.chat.at(-1).text,'كسكسي بعد اللعبة؟');
  await reject(h.call('host','chat',{roomId,text:'too soon'}),'resource-exhausted');
  // Four more spaced messages fill the 6-per-30s window; the seventh is
  // refused even though the 3s spacing was respected.
  for(let i=0;i<4;i++){h.advance(3100);await h.call('host','chat',{roomId,text:'msg '+i});}
  h.advance(3100);
  await reject(h.call('host','chat',{roomId,text:'one too many'}),'resource-exhausted');
  h.advance(30000);
  const after=await h.call('host','chat',{roomId,text:'back again'});
  assert.equal(after.room.chat.at(-1).text,'back again');
  // The guest's own window is independent.
  const guestMsg=await h.call('guest','chat',{roomId,text:'تمام'});
  assert.equal(guestMsg.room.chat.at(-1).text,'تمام');
});

test('chat stays open during the rematch window and closes after it',async()=>{
  const h=harness(['host','guest']);
  const {roomId}=await startedRoom(h,'host','guest');
  const done=await finishMatch(h,roomId,'host');
  assert.equal(done.room.rematchOpen,true);
  const msg=await h.call('guest','chat',{roomId,text:'مباراة حلوة، نعيد؟'});
  assert.equal(msg.room.chat.at(-1).text,'مباراة حلوة، نعيد؟');
  h.advance(3100);
  const masked=await h.call('guest','chat',{roomId,text:'يا حمار'});
  assert.equal(masked.room.chat.at(-1).text,'يا ****','filter applies in the rematch window');
  h.advance(121000);
  await reject(h.call('guest','chat',{roomId,text:'still here?'}),'failed-precondition');
  await reject(h.call('host','chat',{roomId,text:'hello'}),'failed-precondition');
});

test('profane player names are rejected at edit; innocent names pass',async()=>{
  const h=harness(['player']);
  await reject(h.call('player','profile',{name:'كلب الشارع'}),'invalid-argument');
  await reject(h.call('player','profile',{name:'f u c k'}),'invalid-argument');
  const ok=await h.call('player','profile',{name:'خولة'});
  assert.equal(ok.profile.name,'خولة');
  // An unrelated edit with the name unchanged is never blocked.
  const edited=await h.call('player','profile',{age:30});
  assert.equal(edited.profile.name,'خولة');
});

test('joinRoom is refused when any seated member blocked the joiner, at measured cost',async()=>{
  const h=harness(['host','member','joiner']);
  const created=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call('member','joinRoom',{code:created.room.code,password:''});
  await h.call('member','block',{toUid:'joiner'});
  h.db.reads.users=0;
  await reject(h.call('joiner','joinRoom',{code:created.room.code,password:''}),'permission-denied');
  // Measured: joiner profile (1) + both seated members (2). The host-only
  // rule before batch 7 read 2; full-member safety costs +1 here, at most
  // +2 (three seated members), only on a non-member join.
  assert.equal(h.db.reads.users,3);
  await h.call('member','unblock',{toUid:'joiner'});
  const joined=await h.call('joiner','joinRoom',{code:created.room.code,password:''});
  assert.equal(joined.room.players.length,3);
});

test('quickMatch never seats the seeker with a member who blocked them, at measured cost',async()=>{
  const h=harness(['host','member','clean','seeker']);
  const blockedRoom=await h.call('host','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call('member','joinRoom',{code:blockedRoom.room.code,password:''});
  await h.call('member','block',{toUid:'seeker'});
  const cleanRoom=await h.call('clean','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  h.db.reads.users=0;
  const matched=await h.call('seeker','quickMatch',{});
  assert.equal(matched.quickMatch.matched,'joined');
  assert.equal(matched.room._id,cleanRoom.room._id,'fuller blocked room is skipped for the clean one');
  // Measured: seeker profile (1) + blocked room members (2) + clean room
  // member (1) = 4 profile reads. Worst case is capped at six examined
  // candidates: 1 + 6*3 = 19 profile reads plus the 20-room scan.
  assert.equal(h.db.reads.users,4);
});

test('blocking mid-match neither kicks nor breaks the match; invites and requests stay blocked',async()=>{
  const h=harness(['host','guest','third']);
  const {roomId}=await startedRoom(h,'host','guest');
  await h.call('guest','block',{toUid:'host'});
  const polled=await h.call('guest','poll',{roomId});
  assert.equal(polled.room.status,'playing','match continues after a mid-match block');
  assert.equal(polled.room.players.length,2,'nobody is kicked');
  const msg=await h.call('host','chat',{roomId,text:'العب'});
  assert.equal(msg.room.chat.at(-1).text,'العب','server still delivers; personal mute is client-local');
  // Already-existing rules, re-verified: no friend request or invite
  // crosses a block in either direction.
  await reject(h.call('host','requestFriend',{toUid:'guest'}),'permission-denied');
  await reject(h.call('guest','requestFriend',{toUid:'host'}),'permission-denied');
  const waiting=await h.call('third','createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});
  await h.call('third','block',{toUid:'guest'});
  await reject(h.call('third','invite',{roomId:waiting.room._id,toUid:'guest'}),'permission-denied');
});
