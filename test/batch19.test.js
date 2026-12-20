'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,progressView}=require('../service');
const {normalizeEconomy,historyView,HISTORY_MAX}=require('../account-data');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Batch 19 match history. Same in-memory Firestore stand-in as batch12, plus serialized transactions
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
// Terminal-state fixture, as in batch9/12: exact final seat scores (bots
// included) and winner seat, settled by the poll that runs the real
// playing->finished transition in saveRoom.
async function finishSeats(h,roomId,caller,scores,winnerSeat){
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  state.scores=[...scores];state.winner=winnerSeat;
  state.phase='round_end';state.presentation='';
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId);
  const done=await h.call(caller,'poll',{roomId});
  assert.equal(done.room.status,'finished');
  return done;
}
const seatScores=(h,roomId,byUid,botScore=0)=>{
  const scores=[botScore,botScore,botScore,botScore];
  for(const [uid,score] of Object.entries(byUid))scores[seatOf(h,roomId,uid)]=score;
  return scores;
};
const namesOf=(h,roomId)=>JSON.parse(secretOf(h,roomId).state).names;

test('win and loss entries: companions human+bot, gold with missions, rating, rank, pace, target',async()=>{
  const h=harness(['host','guest']);
  Object.assign(h.db.store.get('users/host'),{avatar:'avatar_2',frame:'emerald',effect:'orbit'});
  Object.assign(h.db.store.get('users/guest'),{avatar:'avatar_3',frame:'royal',effect:'comet'});
  const roomId=await startedRoom(h,['host','guest'],{pace:'fast',target:61});
  const names=namesOf(h,roomId),hostSeat=seatOf(h,roomId,'host'),guestSeat=seatOf(h,roomId,'guest');
  const botSeats=[0,1,2,3].filter(seat=>seat!==hostSeat&&seat!==guestSeat);
  const scores=seatScores(h,roomId,{host:64,guest:40});
  scores[botSeats[0]]=52;scores[botSeats[1]]=-8;
  await finishSeats(h,roomId,'host',scores,hostSeat);

  const host=economyOf(h,'host').history,guest=economyOf(h,'guest').history;
  assert.equal(host.length,1);assert.equal(guest.length,1);
  // 20 match gold + 12 missions (play 4 + human 8); rating +12 for 2 humans.
  assert.deepEqual({...host[0],players:undefined},
    {at:NOON,won:true,left:false,score:64,rank:1,target:61,pace:'fast',gold:32,
     ratingDelta:12,players:undefined});
  assert.equal(host[0].players.length,3,'the three companions only, never self');
  assert.deepEqual(host[0].players.find(p=>p.uid==='guest'),
    {uid:'guest',name:'guest',human:true,avatar:'avatar_3',frame:'royal',effect:'comet',score:40});
  const bots=host[0].players.filter(p=>!p.human);
  assert.equal(bots.length,2);
  for(const bot of bots){
    assert.equal(bot.uid,'','a bot carries no uid');
    assert.ok(botSeats.some(seat=>names[seat]===bot.name&&scores[seat]===bot.score),
      'bot name from state.names with its seat score');
  }
  // Rank counts bots too: guest 40 sits behind host 64 and the 52 bot.
  assert.deepEqual({...guest[0],players:undefined},
    {at:NOON,won:false,left:false,score:40,rank:3,target:61,pace:'fast',gold:17,
     ratingDelta:-12,players:undefined});
  assert.deepEqual(guest[0].players.find(p=>p.uid==='host'),
    {uid:'host',name:'host',human:true,avatar:'avatar_2',frame:'emerald',effect:'orbit',score:64});

  const own=await h.call('host','ownProfile');
  assert.deepEqual(own.profile.history,host,'ownProfile carries the stored history');
});

test('tied scores share a rank; solo bot match records bots and no rating move',async()=>{
  const h=harness(['solo']);
  const roomId=await startedRoom(h,['solo']);
  const soloSeat=seatOf(h,roomId,'solo');
  const scores=[10,10,10,-5];scores[soloSeat]=35;
  const tiedSeat=[0,1,2,3].find(seat=>seat!==soloSeat);
  scores[tiedSeat]=35;
  await finishSeats(h,roomId,'solo',scores,soloSeat);
  const [entry]=economyOf(h,'solo').history;
  assert.equal(entry.rank,1,'tied at the top shares rank 1');
  assert.equal(entry.won,true);
  assert.equal(entry.ratingDelta,0,'bots only: rating never moves');
  assert.equal(entry.gold,4,'no match gold solo; play mission only');
  assert.equal(entry.pace,'normal');
  assert.ok(entry.players.every(p=>p.human===false&&p.uid===''));
  assert.deepEqual(entry.players.map(p=>p.score).sort((a,b)=>b-a),
    [0,1,2,3].filter(seat=>seat!==soloSeat).map(seat=>scores[seat]).sort((a,b)=>b-a));
});

test('leaver is recorded honestly: left, not won, no gold, rating still settles',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const guestSeat=seatOf(h,roomId,'guest');
  await h.call('guest','leave',{roomId});
  // The abandoned seat goes on to top the table and win without its owner.
  await finishSeats(h,roomId,'host',seatScores(h,roomId,{host:40},0).map(
    (score,seat)=>seat===guestSeat?70:score),guestSeat);
  const [guest]=economyOf(h,'guest').history;
  assert.deepEqual([guest.left,guest.won,guest.score,guest.rank,guest.gold,guest.ratingDelta],
    [true,false,70,1,0,12]);
  assert.deepEqual(guest.players.find(p=>p.uid==='host'),
    {uid:'host',name:'host',human:true,avatar:'avatar_1',frame:'',effect:'',score:40});
  const [host]=economyOf(h,'host').history;
  assert.deepEqual([host.left,host.won,host.rank],[false,false,2]);
  assert.deepEqual(host.players.find(p=>p.uid==='guest'),
    {uid:'guest',name:'guest',human:true,avatar:'avatar_1',frame:'',effect:'',score:70},
    'the leaver stays a named human companion, not a bot');
  const own=await h.call('guest','ownProfile');
  assert.equal(own.profile.history[0].left,true,'leaver reads their own entry');
});

test('cap 20 newest first: settlement drops the oldest, normalize sorts and repairs',async()=>{
  const h=harness(['host']);
  const old=Array.from({length:20},(_,i)=>({at:NOON-(i+1)*60000,won:i%2===0,left:false,
    score:30-i,rank:2,target:31,pace:'normal',gold:5,ratingDelta:0,players:[]}));
  setEconomy(h,'host',{history:old});
  const roomId=await startedRoom(h,['host']);
  await finishSeats(h,roomId,'host',seatScores(h,roomId,{host:35}),seatOf(h,roomId,'host'));
  const history=economyOf(h,'host').history;
  assert.equal(history.length,HISTORY_MAX);
  assert.equal(history[0].at,NOON,'newest first');
  assert.equal(history[1].at,old[0].at);
  assert.equal(history.at(-1).at,old[18].at,'the oldest entry fell off');

  const many=Array.from({length:25},(_,i)=>({at:NOON-i*1000,score:i,players:[]})).reverse();
  const normalized=normalizeEconomy({history:many}).history;
  assert.equal(normalized.length,20);
  assert.deepEqual(normalized.map(e=>e.at),
    Array.from({length:20},(_,i)=>NOON-i*1000),'unsorted input keeps the newest 20');

  const corrupt=normalizeEconomy({history:[null,'junk',{at:'x',won:'yes',left:1,score:-999999,
    rank:99,target:-3,pace:'turbo',gold:-5,ratingDelta:99999,players:[
      {uid:'ok_uid',name:'  '+'ط'.repeat(80)+'  ',human:true,score:12.9},
      {uid:'bad uid!',name:'',human:true,score:'x'},
      {uid:'bot-uid',name:'سالم',human:false,score:3},
      {uid:'fourth',name:'extra',human:true,score:1},null]}]}).history;
  assert.equal(corrupt.length,1,'non-object entries drop');
  assert.deepEqual({...corrupt[0],players:undefined},
    {at:0,won:false,left:false,score:-100000,rank:4,target:0,pace:'normal',gold:0,
     ratingDelta:1000,players:undefined});
  assert.equal(corrupt[0].players.length,3,'companions capped at three');
  assert.equal(Array.from(corrupt[0].players[0].name).length,64,'names truncated');
  assert.deepEqual(corrupt[0].players[1],{uid:'',name:'لاعب',human:false,avatar:'avatar_1',frame:'',effect:'',score:0},
    'invalid uid is not a human');
  assert.deepEqual(corrupt[0].players[2],{uid:'',name:'سالم',human:false,avatar:'avatar_1',frame:'',effect:'',score:3},
    'a bot uid is stripped');
  assert.deepEqual(normalizeEconomy({history:'junk'}).history,[]);
  assert.deepEqual(normalizeEconomy({}).history,[],'legacy economy gains empty history');
});

test('privacy: history only in ownProfile and the self profile reply',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const done=await finishSeats(h,roomId,'host',
    seatScores(h,roomId,{host:64,guest:40}),seatOf(h,roomId,'host'));
  assert.equal(JSON.stringify(done).includes('"history"'),false,'finished poll hides it');

  const own=await h.call('host','ownProfile');
  assert.equal(own.profile.history.length,1);
  const edited=await h.call('host','profile',
    {name:'host',age:25,country:'LY',gender:'male',avatar:'avatar_1'});
  assert.equal(edited.profile.history.length,1,'self edit reply is truly self');

  for(const [caller,uid] of [['guest','host'],['host','host']]){
    const pub=await h.call(caller,'publicProfile',{uid});
    assert.equal('history' in pub.profile,false,'publicProfile never, even for self');
    assert.equal(JSON.stringify(pub).includes('"history"'),false);
  }
  assert.equal('history' in progressView(economyOf(h,'host'),NOON),false);
  assert.equal('history' in own.profile.progress,false);
  const board=await h.call('guest','leaderboard');
  assert.equal(JSON.stringify(board).includes('"history"'),false,'leaderboard hides it');
  const rooms=await h.call('guest','listRooms',{});
  assert.equal(JSON.stringify(rooms).includes('"history"'),false,'room list hides it');
  const spectate=await h.call('guest','spectateRooms',{});
  assert.equal(JSON.stringify(spectate).includes('"history"'),false,'spectate list hides it');
  assert.deepEqual(historyView(economyOf(h,'guest')).length,1);
});

test('no repeat on re-poll and zero extra writes: one economy write per participant',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const before={users:h.db.writesTo('users/'),rooms:h.db.writesTo('rooms/'),
    secrets:h.db.writesTo('roomSecrets/'),results:h.db.writesTo('roomResults/')};
  await finishSeats(h,roomId,'host',seatScores(h,roomId,{host:64,guest:40}),
    seatOf(h,roomId,'host'));
  assert.equal(h.db.writesTo('users/')-before.users,2,
    'history rides the settlement economy write, no extra write');
  assert.equal(h.db.writesTo('rooms/')-before.rooms,1);
  assert.equal(h.db.writesTo('roomSecrets/')-before.secrets,1);
  assert.equal(h.db.writesTo('roomResults/')-before.results,1);
  const settled={users:h.db.writesTo('users/')};
  for(let i=0;i<3;i++){
    await h.call('host','poll',{roomId});
    await h.call('guest','poll',{roomId});
    await h.call('host','ownProfile');
  }
  assert.equal(economyOf(h,'host').history.length,1,'re-polling never re-appends');
  assert.equal(economyOf(h,'guest').history.length,1);
  assert.equal(economyOf(h,'host').games,1);
  assert.equal(h.db.writesTo('users/'),settled.users,'finished polls write no economy');
});
