'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,progressView}=require('../service');
const {normalizeEconomy,libyaDay,applyMatchProgress,achievementMask}=require('../account-data');

const rid=()=>randomBytes(16).toString('hex');
const NOON=Date.UTC(2026,11,17,12,0,0); // 14:00 in Tripoli, 2026-12-17

// Same in-memory Firestore stand-in as batch8, plus serialized transactions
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

async function startedRoom(h,uids){
  const [host,...guests]=uids;
  const created=await h.call(host,'createRoom',{mode:'FFA',target:31,difficulty:1,isPublic:true,password:''});
  const roomId=created.room._id;
  for(const guest of guests)await h.call(guest,'joinRoom',{code:created.room.code,password:''});
  await h.call(host,'fillBots',{roomId});
  await h.call(host,'start',{roomId});
  return roomId;
}
// Terminal-state fixture: settle a match with exact final scores by putting
// the persisted state at winner and polling, which runs the same saveRoom
// finished transition a real final trick reaches.
async function finishWith(h,roomId,caller,scoresByUid,winnerUid){
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  state.scores=[0,0,0,0];
  for(const [uid,score] of Object.entries(scoresByUid)){
    const participant=secret.matchParticipants.find(p=>p.uid===uid);
    state.scores[participant.index]=score;
  }
  state.winner=secret.matchParticipants.find(p=>p.uid===winnerUid).index;
  state.phase='round_end';state.presentation='';
  secret.state=JSON.stringify(state);
  h.api.invalidateRoom(roomId); // batch 10 live entry must reload the fixture checkpoint
  const done=await h.call(caller,'poll',{roomId});
  assert.equal(done.room.status,'finished');
  return done;
}


// Finish with a recorded round history: changesByRound is an array of
// {uid: change} maps; seats not named get a losing change.
async function finishWithRounds(h,roomId,caller,scoresByUid,winnerUid,changesByRound){
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  state.history=changesByRound.map((changes,i)=>({round:i+1,results:[0,1,2,3].map(seat=>{
    const participant=secret.matchParticipants.find(p=>p.index===seat);
    return {player:seat,bid:5,taken:5,change:participant&&changes[participant.uid]!==undefined?changes[participant.uid]:-10,score:0};
  })}));
  state.round=changesByRound.length;
  secret.state=JSON.stringify(state);
  return finishWith(h,roomId,caller,scoresByUid,winnerUid);
}

test('missions: solo play pays once, rounds mission needs two top rounds, no double pay same day',async()=>{
  const h=harness(['host']);
  let roomId=await startedRoom(h,['host']);
  let done=await finishWithRounds(h,roomId,'host',{host:64},'host',[{host:20},{host:24},{host:20}]);
  assert.deepEqual(done.view.progression.missionsCompleted.map(m=>m.id),['play','rounds']);
  assert.equal(done.view.progression.missionGold,10);
  assert.equal(economyOf(h,'host').gold,10,'solo: no match gold, missions 4+6');
  assert.equal(economyOf(h,'host').roundsWon,3);
  assert.equal(economyOf(h,'host').flawlessWins,1);
  assert.deepEqual(done.view.progression.achievementsUnlocked.map(a=>a.id),
    ['first_table','first_win','flawless','sharp61']);
  const own=await h.call('host','ownProfile');
  assert.deepEqual(own.profile.progress.missions.map(m=>[m.id,m.progress,m.done,m.paid]),
    [['play',1,true,true],['rounds',2,true,true],['human',0,false,false]]);
  assert.equal(own.profile.progress.achievements.unlocked,4);
  // Second match same Libya day (batch 30): level 1 never repeats, but
  // level 2 lands -- play 2 matches (+3) and 4+ top rounds (+4).
  await h.call('host','leave',{roomId});
  roomId=await startedRoom(h,['host']);
  done=await finishWithRounds(h,roomId,'host',{host:64},'host',[{host:20},{host:24}]);
  assert.equal(done.view.progression.missionGold,7);
  assert.deepEqual(done.view.progression.missionsCompleted.map(m=>[m.id,m.level]),
    [['play',2],['rounds',2]]);
  assert.equal(economyOf(h,'host').gold,17);
  assert.equal(economyOf(h,'host').missionPlay,2);
});

test('missions reset on the next Libya day and pay again',async()=>{
  const h=harness(['host']);
  let roomId=await startedRoom(h,['host']);
  await finishWith(h,roomId,'host',{host:35},'host');
  assert.equal(economyOf(h,'host').gold,4);
  await h.call('host','leave',{roomId});
  h.advance(24*3600*1000);
  const own=await h.call('host','ownProfile');
  assert.deepEqual(own.profile.progress.missions.map(m=>m.progress),[0,0,0],'new day, fresh missions');
  roomId=await startedRoom(h,['host']);
  const done=await finishWith(h,roomId,'host',{host:35},'host');
  assert.equal(done.view.progression.missionGold,4);
  assert.equal(economyOf(h,'host').gold,8);
});

test('human and friend missions/counters; public profile hides missions, shows achievements',async()=>{
  const h=harness(['host','guest']);
  h.db.store.get('users/host').contacts=[{uid:'guest',name:'guest'}];
  const roomId=await startedRoom(h,['host','guest']);
  const done=await finishWithRounds(h,roomId,'host',{host:64,guest:40},'host',
    [{host:20,guest:5},{guest:18,host:4},{host:22,guest:6}]);
  assert.deepEqual(done.view.progression.missionsCompleted.map(m=>m.id),['play','rounds','human','all']);
  assert.equal(done.view.progression.missionGold,22,'18 level-1 missions + 4 all-complete bonus');
  const host=economyOf(h,'host'),guest=economyOf(h,'guest');
  assert.equal(host.gold,42,'20 match + 22 missions');
  assert.equal(guest.gold,17,'5 match + play/human missions; one top round is not two');
  assert.deepEqual([host.humanGames,host.friendGames,guest.humanGames,guest.friendGames],[1,1,1,0]);
  assert.ok(done.view.progression.achievementsUnlocked.some(a=>a.id==='friend1'));
  const pub=await h.call('guest','publicProfile',{uid:'host'});
  assert.equal('missions' in pub.profile.progress,false,'missions are private');
  assert.equal('missionsBonus' in pub.profile.progress,false,'mission bonus is private');
  assert.equal('daily' in pub.profile.progress,false);
  assert.ok(pub.profile.progress.achievements.unlocked>=4,'achievements are public prestige');
});

test('veteran backfill: existing stats unlock achievements silently, no re-announce at settlement',async()=>{
  const view=progressView({games:60,wins:12,bestWinStreak:5,bestScore:64},NOON);
  assert.deepEqual(view.achievements.items.filter(a=>a.done).map(a=>a.id),
    ['first_table','games10','fifty_games','first_win','ten_wins','streak3','streak5','sharp61']);
  const h=harness(['host']);
  setEconomy(h,'host',{games:60,wins:12,bestWinStreak:5,bestScore:64});
  const roomId=await startedRoom(h,['host']);
  const done=await finishWith(h,roomId,'host',{host:35},'host');
  assert.deepEqual(done.view.progression.achievementsUnlocked,[],'backfilled ones are not announced as new');
  assert.equal(economyOf(h,'host').achMask,achievementMask(economyOf(h,'host')));
});

test('applyMatchProgress: leaver earns nothing; corrupt mission fields normalize away',()=>{
  const e=normalizeEconomy({missionDay:'junk',missionPlay:9,missionPaidMask:7,achMask:99999});
  assert.deepEqual([e.missionDay,e.missionPlay,e.missionPaidMask,e.achMask],['',0,0,4095]);
  const before=achievementMask(e);
  const out=applyMatchProgress(e,{seated:false,won:true,roundsWon:5,flawless:true,human:true,friend:true,day:'2026-12-17'},before);
  assert.deepEqual([out.missionGold,out.completed.length,e.gold,e.roundsWon,e.humanGames],[0,0,0,0,0]);
});

test('daily streak best is kept for the weekly-presence achievement',async()=>{
  const h=harness(['ana']);
  setEconomy(h,'ana',{dailyDay:'2026-12-16',dailyStreak:6});
  const claimed=await h.call('ana','claimDaily');
  assert.equal(claimed.claimed,true);
  assert.equal(economyOf(h,'ana').bestDailyStreak,7);
  const own=await h.call('ana','ownProfile');
  assert.ok(own.profile.progress.achievements.items.find(a=>a.id==='daily7').done);
});

test('write counts: settlement with missions writes economy once per participant, same as before',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const before=h.db.writesTo('users/');
  await finishWithRounds(h,roomId,'host',{host:64,guest:40},'host',[{host:20},{host:24}]);
  assert.equal(h.db.writesTo('users/')-before,2,'one economy write per participant, missions included');
});
