'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService,progressView}=require('../service');
const {normalizeEconomy,libyaDay}=require('../account-data');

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

// --- Normalization, tiers, legacy ---

test('economy normalization defaults, clamps and repairs corrupt values',()=>{
  assert.deepEqual(normalizeEconomy(undefined),{gold:0,owned:[],points:0,wins:0,games:0,
    rating:1000,ratedGames:0,winStreak:0,bestWinStreak:0,bestScore:0,
    dailyDay:'',dailyStreak:0,lastRatedKey:'',lastRatedDay:'',lastRatedCount:0,
    missionDay:'',missionPlay:0,missionRounds:0,missionHuman:0,missionPaidMask:0,
    roundsWon:0,flawlessWins:0,humanGames:0,friendGames:0,bestDailyStreak:0,achMask:0,history:[]});
  const corrupt=normalizeEconomy({gold:-5,owned:'emerald',points:NaN,wins:'3',games:4.9,
    rating:99999,ratedGames:-1,winStreak:2,bestWinStreak:1,bestScore:-3,
    dailyDay:'2026-02-30',dailyStreak:5,lastRatedKey:'!!',lastRatedDay:'junk',lastRatedCount:9,
    extra:'dropped'});
  assert.deepEqual(corrupt,{gold:0,owned:[],points:0,wins:0,games:4,
    rating:1800,ratedGames:0,winStreak:2,bestWinStreak:2,bestScore:0,
    dailyDay:'',dailyStreak:0,lastRatedKey:'',lastRatedDay:'',lastRatedCount:0,
    missionDay:'',missionPlay:0,missionRounds:0,missionHuman:0,missionPaidMask:0,
    roundsWon:0,flawlessWins:0,humanGames:0,friendGames:0,bestDailyStreak:0,achMask:0,history:[]});
  assert.equal(normalizeEconomy({rating:12}).rating,600);
  assert.equal(normalizeEconomy({rating:'high'}).rating,1000);
  assert.deepEqual(normalizeEconomy({owned:['emerald','emerald',42,'royal']}).owned,['emerald','royal']);
});

test('progressView tiers, win rate and next-claim daily amount',()=>{
  const tier=(rating,ratedGames)=>progressView({rating,ratedGames},NOON).ratingTier;
  assert.equal(tier(1400,4),'غير مصنّف بعد');
  assert.equal(tier(899,5),'ولد الطاولة');assert.equal(tier(900,5),'ضيف المجلس');
  assert.equal(tier(999,5),'ضيف المجلس');assert.equal(tier(1000,5),'لاعب مجلس');
  assert.equal(tier(1099,5),'لاعب مجلس');assert.equal(tier(1100,5),'صيّاد لمّات');
  assert.equal(tier(1199,5),'صيّاد لمّات');assert.equal(tier(1200,5),'شيخ الطاولة');
  assert.equal(tier(1299,5),'شيخ الطاولة');assert.equal(tier(1300,5),'سلطان الكوبي');
  assert.equal(tier(1399,5),'سلطان الكوبي');assert.equal(tier(1400,5),'أسطورة طرنيب');
  const view=progressView({games:3,wins:1,rating:1012,ratedGames:1,winStreak:1,bestWinStreak:2,bestScore:61},NOON);
  assert.equal(view.winRate,0.3333);assert.equal(view.ratingTier,'غير مصنّف بعد');
  assert.deepEqual(view.daily,{available:true,streak:1,reward:10,day:'2026-12-17',resetsAt:Date.UTC(2026,11,17,22,0,0)});
  assert.equal(view.missions.length,3);assert.equal(view.achievements.total,42);
  // Already claimed today: reward is tomorrow's amount, streak is current.
  const claimed=progressView({dailyDay:'2026-12-17',dailyStreak:3},NOON);
  assert.deepEqual(claimed.daily,{available:false,streak:3,reward:16,day:'2026-12-17',resetsAt:Date.UTC(2026,11,17,22,0,0)});
  // Account wrapper form is accepted too.
  assert.equal(progressView({value:{games:2,wins:2}},NOON).winRate,1);
});

test('legacy wallet/stats migrate into a normalized economy with progress',async()=>{
  const h=harness([]);
  seedUser(h.db,'legacy');
  delete h.db.store.get('users/legacy').economy;
  h.db.store.set('wallets/legacy',{gold:33,owned:['emerald']});
  h.db.store.set('rankedStats/legacy',{points:44,wins:2,games:5});
  const own=await h.call('legacy','ownProfile');
  assert.equal(own.profile.points,44);assert.equal(own.profile.gold,33);
  assert.equal(own.profile.progress.rating,1000);
  assert.equal(own.profile.progress.games,5);
  assert.equal(own.profile.progress.winRate,0.4);
  assert.equal(own.profile.progress.daily.available,true);
  const stored=economyOf(h,'legacy');
  assert.equal(stored.rating,1000);assert.equal(stored.dailyDay,'');assert.equal(stored.gold,33);
  assert.equal(h.db.store.has('wallets/legacy'),false);
  assert.equal(h.db.store.has('rankedStats/legacy'),false);
});

// --- Match settlement ---

test('solo bot match settles streak/best but never rating or gold',async()=>{
  const h=harness(['host']);
  const roomId=await startedRoom(h,['host']);
  assert.deepEqual(secretOf(h,roomId).matchParticipants,[{uid:'host',index:seatOf(h,roomId,'host')}]);
  const done=await finishWith(h,roomId,'host',{host:35},'host');
  const e=economyOf(h,'host');
  assert.deepEqual([e.games,e.wins,e.points,e.gold,e.rating,e.ratedGames,e.winStreak,e.bestWinStreak,e.bestScore],
    [1,1,10,4,1000,0,1,1,35]);
  assert.equal(done.view.progression.missionGold,4);
  assert.deepEqual(done.view.progression.missionsCompleted.map(m=>m.id),['play']);
  assert.deepEqual(done.view.progression.achievementsUnlocked.map(a=>a.id),['first_table','first_win']);
  assert.equal('progressionByUid' in done.room,false);
  assert.equal(JSON.stringify(done).includes('progressionByUid'),false);
  assert.equal(JSON.stringify(done).includes('matchParticipants'),false);
});

test('two humans: Elo +-12, streaks, points and gold as before, own progression only',async()=>{
  const h=harness(['host','guest']);
  setEconomy(h,'host',{winStreak:2,bestWinStreak:2,bestScore:40});
  setEconomy(h,'guest',{winStreak:3,bestWinStreak:5,bestScore:70});
  const roomId=await startedRoom(h,['host','guest']);
  assert.deepEqual(secretOf(h,roomId).matchParticipants.map(p=>p.uid).sort(),['guest','host']);
  const done=await finishWith(h,roomId,'host',{host:60,guest:40},'host');
  const host=economyOf(h,'host'),guest=economyOf(h,'guest');
  assert.deepEqual([host.games,host.wins,host.points,host.gold,host.rating,host.ratedGames,host.winStreak,host.bestWinStreak,host.bestScore],
    [1,1,10,32,1012,1,3,3,60]);
  assert.deepEqual([guest.games,guest.wins,guest.points,guest.gold,guest.rating,guest.ratedGames,guest.winStreak,guest.bestWinStreak,guest.bestScore],
    [1,0,2,17,988,1,0,5,70]);
  assert.equal(host.lastRatedDay,'2026-12-17');assert.equal(host.lastRatedCount,1);
  assert.equal(host.lastRatedKey,guest.lastRatedKey);assert.ok(host.lastRatedKey.length>=32);
  assert.equal(done.view.progression.gold,20);assert.equal(done.view.progression.missionGold,12);
  assert.deepEqual(done.view.progression.missionsCompleted.map(m=>m.id),['play','human']);
  const guestView=await h.call('guest','poll',{roomId});
  assert.equal(guestView.view.progression.gold,5);
  assert.equal(guestView.view.progression.missionGold,12);
  assert.equal(guestView.view.progression.ratingDelta,-12);
  assert.equal(JSON.stringify(guestView).includes('progressionByUid'),false);
  assert.equal(JSON.stringify(guestView).includes('matchParticipants'),false);
  assert.deepEqual(Object.keys(roomOf(h,roomId).progressionByUid).sort(),['guest','host']);
});

test('three humans: K=32 placement deltas +16/0/-16',async()=>{
  const h=harness(['host','guest','third']);
  const roomId=await startedRoom(h,['host','guest','third']);
  await finishWith(h,roomId,'host',{host:60,guest:50,third:40},'host');
  assert.equal(economyOf(h,'host').rating,1016);
  assert.equal(economyOf(h,'guest').rating,1000);
  assert.equal(economyOf(h,'third').rating,984);
  assert.equal(economyOf(h,'guest').points,2);
  assert.equal(economyOf(h,'third').gold,17);
});

test('tied scores share placement and are never forced; sole winner moves at least 1',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const done=await finishWith(h,roomId,'host',{host:50,guest:50},'host');
  assert.equal(done.view.progression.ratingDelta,0,'tie at equal rating stays 0');
  assert.equal(economyOf(h,'host').rating,1000);
  assert.equal(economyOf(h,'guest').rating,1000);
  assert.equal(economyOf(h,'host').ratedGames,1);

  const h2=harness(['host','guest']);
  setEconomy(h2,'host',{rating:1700,ratedGames:9});
  const room2=await startedRoom(h2,['host','guest']);
  const done2=await finishWith(h2,room2,'host',{host:60,guest:40},'host');
  assert.equal(done2.view.progression.ratingDelta,1,'rounded-to-zero win still moves +1');
  assert.equal(economyOf(h2,'guest').rating,999);
});

test('same group same Libya day decays 1/.5/.25/0 across rematches; different group resets',async()=>{
  const h=harness(['host','guest']);
  let roomId=await startedRoom(h,['host','guest']);
  const deltas=[];
  for(let match=0;match<4;match++){
    const done=await finishWith(h,roomId,'host',{host:60,guest:40},'host');
    deltas.push(done.view.progression.ratingDelta);
    assert.equal(economyOf(h,'host').lastRatedCount,match+1);
    assert.equal(economyOf(h,'host').ratedGames,match+1);
    if(match<3){
      await h.call('host','rematchVote',{roomId,accept:true});
      const started=await h.call('guest','rematchVote',{roomId,accept:true});
      assert.equal(started.room.status,'playing');
      // Participants are re-recorded after the rematch shuffle/prune.
      assert.deepEqual(secretOf(h,roomId).matchParticipants,
        roomOf(h,roomId).players.map(p=>({uid:p.uid,index:p.index})));
      assert.equal('progressionByUid' in roomOf(h,roomId),false,'old progression cleared at start');
    }
  }
  assert.deepEqual(deltas,[12,6,3,0]);
  assert.equal(economyOf(h,'guest').rating,1000-12-6-3);

  // A different group the same day is back to full weight.
  const h2=harness(['host','guest']);
  setEconomy(h2,'host',{lastRatedKey:'someothergroup',lastRatedDay:'2026-12-17',lastRatedCount:3});
  setEconomy(h2,'guest',{lastRatedKey:'someothergroup',lastRatedDay:'2026-12-17',lastRatedCount:3});
  const room2=await startedRoom(h2,['host','guest']);
  const done=await finishWith(h2,room2,'host',{host:60,guest:40},'host');
  assert.equal(done.view.progression.ratingDelta,12);
  assert.equal(economyOf(h2,'host').lastRatedCount,1);
});

test('leaver settles as a loss with rating delta, no points/gold, and reads result after room deletion',async()=>{
  const h=harness(['host','guest']);
  setEconomy(h,'guest',{points:7,gold:9,winStreak:4,bestWinStreak:4});
  const roomId=await startedRoom(h,['host','guest']);
  const guestSeat=seatOf(h,roomId,'guest'),hostSeat=seatOf(h,roomId,'host');
  await h.call('guest','leave',{roomId});
  assert.deepEqual(roomOf(h,roomId).players.map(p=>p.uid),['host']);
  assert.equal(secretOf(h,roomId).matchParticipants.length,2,'leaver stays a participant');
  // Real final trick: host's 11-bid lands and finishes the match.
  const secret=secretOf(h,roomId),state=JSON.parse(secret.state);
  Object.assign(state,{round:2,phase:'collecting',presentation:'',bids:[0,0,0,0],
    taken:[0,0,0,0],tricks:10,lead:hostSeat,trick:[13,14,15,16],turnDueAt:h.now()});
  state.bids[hostSeat]=11;state.taken[hostSeat]=10;state.trick[hostSeat]=25;
  secret.state=JSON.stringify(state);
  const done=await h.call('host','poll',{roomId});
  assert.equal(done.room.status,'finished');assert.equal(done.view.winner,hostSeat);
  const guest=economyOf(h,'guest'),host=economyOf(h,'host');
  assert.deepEqual([guest.games,guest.wins,guest.points,guest.gold,guest.rating,guest.ratedGames,guest.winStreak,guest.bestWinStreak],
    [1,0,7,9,988,1,0,4]);
  // One seated human left: match gold rule unchanged (0); the 12 is mission gold.
  assert.deepEqual([host.games,host.wins,host.points,host.gold,host.rating],[1,1,10,12,1012]);
  await assert.rejects(h.call('guest','poll',{roomId}),e=>e.code==='permission-denied');
  // Maintenance deletes the room; the result snapshot still serves the leaver.
  h.db.store.delete(`rooms/${roomId}`);h.db.store.delete(`roomSecrets/${roomId}`);
  h.advance(6000); // past the 5s poll snapshot cache maintenance would invalidate
  const returned=await h.call('guest','poll',{roomId});
  assert.equal(returned.view.seat,guestSeat);
  assert.equal(returned.view.progression.xp,0);assert.equal(returned.view.progression.gold,0);
  assert.equal(returned.view.progression.missionGold,0,'leaver earns no mission gold');
  assert.deepEqual(returned.view.progression.missionsCompleted,[]);
  assert.equal(JSON.stringify(returned).includes('progressionByUid'),false);
  const hostReturned=await h.call('host','poll',{roomId});
  assert.equal(hostReturned.view.progression.ratingDelta,12);
});

test('abandoned seat winning still counts as a loss, rating follows placement',async()=>{
  const h=harness(['host','guest']);
  setEconomy(h,'guest',{winStreak:2,bestWinStreak:2});
  const roomId=await startedRoom(h,['host','guest']);
  await h.call('guest','leave',{roomId});
  await finishWith(h,roomId,'host',{host:40,guest:70},'guest');
  const guest=economyOf(h,'guest');
  assert.deepEqual([guest.games,guest.wins,guest.points,guest.gold,guest.winStreak,guest.rating],
    [1,0,0,0,0,1012]);
  assert.equal(economyOf(h,'host').wins,0);
  assert.equal(economyOf(h,'host').points,2);
});

test('quick match records participants at deadline start and at four-human start',async()=>{
  const h=harness(['host','guest']);
  const created=await h.call('host','quickMatch',{});
  const roomId=created.room._id;
  await h.call('guest','quickMatch',{});
  assert.equal(roomOf(h,roomId).status,'waiting');
  h.advance(12001);
  const started=await h.call('host','poll',{roomId});
  assert.equal(started.room.status,'playing');
  assert.deepEqual(secretOf(h,roomId).matchParticipants,
    roomOf(h,roomId).players.map(p=>({uid:p.uid,index:p.index})));

  const h2=harness(['ana','bob','cid','dan']);
  let last;
  for(const uid of ['ana','bob','cid','dan'])last=await h2.call(uid,'quickMatch',{});
  assert.equal(last.room.status,'playing');
  assert.equal(secretOf(h2,last.room._id).matchParticipants.length,4);
  assert.deepEqual(secretOf(h2,last.room._id).matchParticipants.map(p=>p.uid).sort(),
    ['ana','bob','cid','dan']);
});

// --- Profiles and leaderboard privacy ---

test('own/profile progress carries daily; publicProfile progress never does',async()=>{
  const h=harness(['ana','bob']);
  setEconomy(h,'bob',{games:10,wins:6,points:80,rating:1160,ratedGames:8,dailyDay:'2026-12-17',dailyStreak:4});
  const own=await h.call('ana','ownProfile');
  assert.equal(own.profile.progress.daily.available,true);
  assert.equal(own.profile.points,0);assert.equal(own.profile.gold,0);
  const edited=await h.call('ana','profile',{name:'ana',age:25,country:'LY',gender:'female',avatar:'avatar_1'});
  assert.equal(edited.profile.progress.daily.day,'2026-12-17');
  const pub=await h.call('ana','publicProfile',{uid:'bob'});
  assert.equal(pub.profile.points,80);assert.equal(pub.profile.games,10);assert.equal(pub.profile.wins,6);
  assert.equal(pub.profile.progress.rating,1160);
  assert.equal(pub.profile.progress.ratingTier,'صيّاد لمّات');
  assert.equal('daily' in pub.profile.progress,false,'daily streak is private');
  const selfPub=await h.call('bob','publicProfile',{uid:'bob'});
  assert.equal('daily' in selfPub.profile.progress,false);
});

test('leaderboard keeps points order and adds rating fields',async()=>{
  const h=harness(['ana','bob','cid']);
  setEconomy(h,'ana',{points:50,wins:2,games:4,rating:1300,ratedGames:9});
  setEconomy(h,'bob',{points:90,wins:5,games:8,rating:900,ratedGames:7});
  setEconomy(h,'cid',{points:10,wins:0,games:1});
  const board=await h.call('ana','leaderboard');
  assert.deepEqual(board.items.map(item=>item.uid),['bob','ana','cid'],'order stays by points');
  assert.deepEqual(board.items.map(item=>[item.rating,item.ratingTier,item.ratedGames]),
    [[900,'ضيف المجلس',7],[1300,'سلطان الكوبي',9],[1000,'غير مصنّف بعد',0]]);
});

// --- Daily claim ---

test('claimDaily follows the Libya day boundary and streak chain',async()=>{
  // 23:30 UTC is already 01:30 next day in Tripoli.
  const h=harness(['ana'],Date.UTC(2026,11,17,23,30,0));
  assert.equal(libyaDay(h.now()),'2026-12-18');
  setEconomy(h,'ana',{gold:5,dailyDay:'2026-12-17',dailyStreak:3});
  const own=await h.call('ana','ownProfile');
  assert.deepEqual(own.profile.progress.daily,{available:true,streak:4,reward:16,day:'2026-12-18',resetsAt:Date.UTC(2026,11,18,22,0,0)});
  const claimed=await h.call('ana','claimDaily');
  assert.deepEqual([claimed.claimed,claimed.reward,claimed.gold],[true,16,21]);
  assert.deepEqual(claimed.progress.daily,{available:false,streak:4,reward:18,day:'2026-12-18',resetsAt:Date.UTC(2026,11,18,22,0,0)});
  assert.deepEqual([economyOf(h,'ana').dailyDay,economyOf(h,'ana').dailyStreak],['2026-12-18',4]);
  const again=await h.call('ana','claimDaily');
  assert.deepEqual([again.claimed,again.alreadyClaimed,again.gold],[false,true,21]);
});

test('claimDaily broken streak resets, long streak caps at 22, complete profile required',async()=>{
  const h=harness(['ana','bob','cid']);
  setEconomy(h,'ana',{dailyDay:'2026-12-15',dailyStreak:6});
  const broken=await h.call('ana','claimDaily');
  assert.deepEqual([broken.reward,economyOf(h,'ana').dailyStreak],[10,1]);
  setEconomy(h,'bob',{dailyDay:'2026-12-16',dailyStreak:10});
  const capped=await h.call('bob','claimDaily');
  assert.deepEqual([capped.reward,economyOf(h,'bob').dailyStreak],[22,11]);
  Object.assign(h.db.store.get('users/cid'),{age:0,gender:'other',profileComplete:false});
  await assert.rejects(h.call('cid','claimDaily'),e=>e.code==='failed-precondition');
  await assert.rejects(h.call('ana','claimDaily',{day:'2026-12-17'}),e=>e.code==='invalid-argument');
});

test('claimDaily pays once under same-requestId retry and simultaneous claims',async()=>{
  const h=harness(['ana','bob']);
  const requestId=rid();
  const first=await h.call('ana','claimDaily',{},requestId);
  const retry=await h.call('ana','claimDaily',{},requestId);
  assert.deepEqual(retry,first);
  assert.equal(economyOf(h,'ana').gold,10);
  const [a,b]=await Promise.all([h.call('bob','claimDaily'),h.call('bob','claimDaily')]);
  assert.deepEqual([a.claimed,b.claimed].sort(),[false,true]);
  assert.equal(economyOf(h,'bob').gold,10,'exactly one simultaneous claim pays');
});

// --- Write counts ---

test('write counts: finish settles each participant once, claim writes economy+receipt only',async()=>{
  const h=harness(['host','guest']);
  const roomId=await startedRoom(h,['host','guest']);
  const before={users:h.db.writesTo('users/'),rooms:h.db.writesTo('rooms/'),
    secrets:h.db.writesTo('roomSecrets/'),results:h.db.writesTo('roomResults/')};
  await h.call('host','poll',{roomId});
  assert.equal(h.db.writesTo('users/'),before.users,'playing polls write no economy');
  await finishWith(h,roomId,'host',{host:60,guest:40},'host');
  assert.equal(h.db.writes.get('users/host'),1,'one economy write for the host at finish');
  assert.equal(h.db.writes.get('users/guest'),1,'one economy write for the guest at finish');
  assert.equal(h.db.writesTo('rooms/')-before.rooms,1);
  assert.equal(h.db.writesTo('roomSecrets/')-before.secrets,1);
  assert.equal(h.db.writesTo('roomResults/')-before.results,1);

  // A leaver adds exactly one economy write at the finish.
  const h2=harness(['host','guest']);
  const room2=await startedRoom(h2,['host','guest']);
  await h2.call('guest','leave',{roomId:room2});
  const guestWrites=h2.db.writes.get('users/guest')||0;
  await finishWith(h2,room2,'host',{host:60,guest:40},'host');
  assert.equal((h2.db.writes.get('users/guest')||0)-guestWrites,1);

  const h3=harness(['ana']);
  await h3.call('ana','claimDaily');
  assert.equal(h3.db.writes.get('users/ana'),1,'claim: one economy write');
  assert.equal(h3.db.writesTo('operations/'),1,'claim: one receipt write');
  await h3.call('ana','claimDaily');
  assert.equal(h3.db.writes.get('users/ana'),1,'already claimed: no economy write');
  assert.equal(h3.db.writesTo('operations/'),2,'already claimed: receipt only');
});
