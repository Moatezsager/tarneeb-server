'use strict';
const {react:botReact}=require('./bot-reactions');
const {randomBytes,randomInt,scrypt,createHash} = require('node:crypto');
const {promisify} = require('node:util');
const {Timestamp} = require('firebase-admin/firestore');
const {AppError:HttpsError} = require('./errors');
const engine = require('./engine');
const {completeProfile,validateProfileEdit}=require('./profile');
const {removeMember,removeRoom}=require('./room-lifecycle');
const {economy,saveEconomy,contacts,saveContacts,hasFriend,MAX_CONTACTS,progressView,historyView,HISTORY_MAX,ratingTier,rankView,libyaDay,previousDay,dailyReward,achievementMask,applyMatchProgress}=require('./account-data');
const {queueDeletion}=require('./account-deletion');
const {maskProfanity,containsProfanity}=require('./profanity');
const {createQuota,wrapDb}=require('./quota');
const {createPushSender,validateSubscription}=require('./push');
const VERSION=3, HOUR=3600000, REMATCH_MS=120000, QUICK_START_MS=12000;
// Batch 10 (free-plan quota): a playing room lives in process memory and
// Firestore is only a checkpoint store. A checkpoint lands at every round
// boundary and at least every CHECKPOINT_MS while the room is active, so a
// Render restart replays at most one checkpoint window of the current
// round; scores, economy and finished results are always checkpointed.
const CHECKPOINT_MS=60000, LIVE_ROOM_CAP=256;
const UPGRADE_MESSAGE='إصدار اللعبة قديم؛ حدّث اللعبة أو أعد تحميل الصفحة';
// The hub sends a presence heartbeat every 3 minutes; the previous 150s window
// showed a seated player as offline for 30s between beats. Keep a margin.
const ONLINE_MS=200000;
// Batch 13 spectating: public unlocked tables only, a small in-memory
// audience per room, and a poll cadence the client is told to keep.
const MAX_SPECTATORS=20,SPECTATOR_POLL_MS=3000,SPECTATOR_TTL_MS=15000;
// Batch 20 table stickers: twelve friendly Libyan phrases, whitelist ids
// only, never free text. Stickers are ephemeral table talk, so they live
// in process memory (single instance, like presence) and cost zero
// Firestore reads/writes; a restart simply forgets the last few seconds.
const STICKERS=new Set(['ya_salam','sahhit','haya_bina','warta','kasartaha','biltawfiq',
  'laaba_hilwa','asif','istanna','bravo','ya_satir','tamam']);
const STICKER_TTL_MS=7000;
const roomStickers=new Map(); // roomId -> [{id,uid,seat,sticker,at}]
// Batch 35 quick reactions: tapping a player's avatar sends one of six
// friendly effects at their seat. Same contract as stickers: whitelist ids
// only, process memory only, zero Firestore reads/writes, rides the ordinary
// poll/spectate replies. Old clients ignore the extra field.
const REACTIONS=new Set(['hit','blast','aim','ice','laugh','clap']);
const roomReactions=new Map(); // roomId -> [{id,uid,seat,target,fx,at}]
function reactionView(roomId,now,stripUid=false){
  const list=roomReactions.get(roomId);if(!list)return [];
  const fresh=list.filter(item=>now-item.at<STICKER_TTL_MS);
  if(!fresh.length){roomReactions.delete(roomId);return [];}
  if(fresh.length!==list.length)roomReactions.set(roomId,fresh);
  return fresh.map(item=>stripUid?{id:item.id,seat:item.seat,target:item.target,fx:item.fx,at:item.at}:{...item});
}
function stickerView(roomId,now,stripUid=false){
  const list=roomStickers.get(roomId);if(!list)return [];
  const fresh=list.filter(item=>now-item.at<STICKER_TTL_MS);
  if(!fresh.length){roomStickers.delete(roomId);return [];}
  if(fresh.length!==list.length)roomStickers.set(roomId,fresh);
  return fresh.map(item=>stripUid?{id:item.id,seat:item.seat,sticker:item.sticker,at:item.at}:{...item});
}
const CATALOG=[
  {id:'emerald',kind:'frame',name:'إطار الزمرد',price:100},
  {id:'royal',kind:'frame',name:'الإطار الملكي',price:250},
  {id:'ruby',kind:'frame',name:'إطار الياقوت',price:500},
  {id:'falcon',kind:'frame',name:'جناح الصقر',price:180},
  {id:'lunar',kind:'frame',name:'هلال الفضة',price:320},
  {id:'sunforge',kind:'frame',name:'تاج الشمس',price:650},
  {id:'phoenix_gold',kind:'frame',name:'أجنحة العنقاء',price:1800},
  {id:'scarlet_court',kind:'frame',name:'عرش الياقوت',price:2600},
  {id:'sovereign_laurel',kind:'frame',name:'إكليل الملوك',price:3500},
  {id:'inferno_dragon',kind:'frame',name:'تنّين اللهب',price:4200},
  {id:'comet',kind:'effect',name:'شرارة العنبر',price:120},
  {id:'orbit',kind:'effect',name:'مدار اللؤلؤ',price:220},
  {id:'pulse',kind:'effect',name:'نبض الياقوت',price:380},
  {id:'aurora',kind:'effect',name:'شفق الزمرد',price:620},
  {id:'royal_sweep',kind:'effect',name:'لمعة التاج',price:780},
  {id:'ember_ring',kind:'effect',name:'جمر التنين',price:980},
  // Batch 17 table sets (felt + card back as one set). Prices sit against
  // the 10-22 gold daily reward and up to 18 gold/day of missions: the
  // first set is about a week of play, the last a long-term goal.
  {id:'classic',kind:'table',name:'لبّاد النادي',price:0},
  {id:'sahara',kind:'table',name:'رمل الصحراء',price:150},
  {id:'mediterranean',kind:'table',name:'بحر ليبيا',price:300},
  {id:'tripoli_night',kind:'table',name:'ليل طرابلس',price:500},
  {id:'marble',kind:'table',name:'رخام أبيض',price:800},
  {id:'royal_gold',kind:'table',name:'ذهبي ملكي',price:1200},
];
const validCosmetic=(value,kind)=>CATALOG.some(item=>item.id===value&&item.kind===kind)?value:'';
const cosmetics=p=>({frame:validCosmetic(p.frame,'frame'),effect:validCosmetic(p.effect,'effect'),table:validCosmetic(p.table,'table')});
// A room always renders some set: unset, cleared or legacy values are classic.
const tableSkinOf=value=>validCosmetic(value,'table')||'classic';
const storeView=(wallet,p)=>({gold:wallet?.gold||0,owned:wallet?.owned||[],equipped:validCosmetic(p.frame,'frame'),equippedEffect:validCosmetic(p.effect,'effect'),equippedTable:tableSkinOf(p.table),items:CATALOG});
const fail=(code,message)=>{throw new HttpsError(code,message);};
const id=(x)=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
function str(x,min,max){if(typeof x!=='string'||x.trim().length<min||x.length>max)fail('invalid-argument','بيانات غير صالحة');return x.trim();}
function keys(d,allowed){if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).some(k=>!allowed.includes(k)))fail('invalid-argument','حقول غير مسموحة');}
const stamp=n=>Timestamp.fromMillis(n);
const hash=x=>createHash('sha256').update(x).digest('hex');
function pendingRequest(snapshot,now){const request=snapshot.data();return request?.status==='pending'&&request.createdAt?.toMillis()>now-7*24*HOUR&&(!request.expiresAt||request.expiresAt.toMillis()>now);}
function presenceView(p={},now=Date.now()){
  const lastSeenAt=p.lastSeen?.toMillis?.()||0;
  const online=p.status==='online'&&lastSeenAt>now-ONLINE_MS;
  return {online,status:online?'online':'offline',lastSeenAt};
}
// searchId is a contact handle: only the owner and friends receive it.
// Everyone else gets name/avatar/country/status (online or offline) only.
function safeProfile(p,now=Date.now(),full=false){return {uid:p.uid,name:p.name,...(full?{searchId:p.searchId}:{}),country:p.country,gender:p.gender,avatar:p.avatar,...cosmetics(p),points:p.points||0,...(p.showAge===true&&Number.isInteger(p.age)&&p.age>=1&&p.age<=120?{age:p.age}:{}),status:presenceView(p,now).status};}
function player(p,index){return {uid:p.uid,name:p.name,avatar:p.avatar,...cosmetics(p),country:p.country,index,status:'connected'};}
// Personal block list lives on the owner's profile document (like contacts),
// so checks reuse profile reads that already happen; it is never serialized
// into any profile/room view, only returned by the owner's blockedList op.
const blockedIds=p=>(Array.isArray(p?.blocked)?p.blocked:[]).map(b=>typeof b==='string'?b:b?.uid).filter(Boolean);
const hasBlocked=(p,other)=>blockedIds(p).includes(other);
// Batch 18 invite code: the 6-char code alone is the full credential for
// locked/private rooms, so it never rides a public view. publicRoom strips
// it; only reply() (members only, it refuses non-players) adds it back.
// Admin views and a pending invite to a friend carry it deliberately.
const CODE_FAIL='رمز الغرفة غير صحيح أو منتهٍ';
const normalizeRoomCode=x=>typeof x==='string'?x.replace(/[\s-]+/g,'').toUpperCase():'';
const validRoomCode=x=>/^[A-Z2-9]{6}$/.test(x);
// joinable/full count humans only: a waiting room filled with bots still
// accepts a human who replaces a bot seat, exactly as joinRoom allows.
function publicRoom(r){const {secret,code,gameState,chatCooldown,chat,botReaction,stickers,reactions,memberUids,kickedUids,rematchVotes,rematchUntil,progressionByUid,...data}=r;const humans=(r.players||[]).length;return {...data,tableSkin:tableSkinOf(r.tableSkin),pace:r.pace==='fast'?'fast':'normal',quickMatch:r.quickMatch===true,quickStartAt:r.quickStartAt?.toMillis?.()||0,full:humans>=4,joinable:r.status==='waiting'&&humans<4,createdAt:r.createdAt.toMillis(),updatedAt:r.updatedAt.toMillis(),expiresAt:r.expiresAt.toMillis()};}
// Room pace (batch 4): optional createRoom field, protocol 3 unchanged.
// Rooms created before it (and old clients) have no pace and stay normal.
// Fast shortens presentation/bot/collect waits most and the human turn to
// 15s, still generous on a slow connection; polling and writes are unchanged.
const PACE={normal:{human:25,bot:1.6,swapBot:3,collect:2200,reveal:4500,swapResult:3200,roundEnd:15000},
  fast:{human:15,bot:0.9,swapBot:1.8,collect:1400,reveal:3000,swapResult:2200,roundEnd:10000}};
const paceOf=r=>r?.pace==='fast'?PACE.fast:PACE.normal;
// Idle autopilot (batch 8): a connected human who lets two full turn budgets
// expire in a row keeps the seat, but later turns get a short visible budget
// before the bot plays. Any successful human action (move, ready, chat)
// resets the streak at once; polling never does. The streak rides inside
// the checkpointed state, so it survives restarts from the last checkpoint
// with no extra writes. New rounds
// and new matches reset it.
const AUTOPILOT_SECONDS=6, AUTOPILOT_AFTER=2;
function idleStreak(state){
  if(!Array.isArray(state.idleStreak)||state.idleStreak.length!==4)state.idleStreak=[0,0,0,0];
  return state.idleStreak;
}
const autopilotSeats=state=>idleStreak(state).map(n=>n>=AUTOPILOT_AFTER);
// Returns true when the streak actually changed, so callers persist the state
// in the same write they already make. A seat restored mid-turn gets the
// full human budget from now instead of the leftover autopilot seconds.
function wakeSeat(state,room,uid,now){
  if(!state||state.winner>=0)return false;
  const seat=room.players.find(p=>p.uid===uid);
  if(!seat||!idleStreak(state)[seat.index])return false;
  const wasAutopilot=state.idleStreak[seat.index]>=AUTOPILOT_AFTER;
  state.idleStreak[seat.index]=0;
  if(wasAutopilot&&state.current===seat.index&&!state.presentation&&
      ['swapping','bidding','playing'].includes(state.phase)){
    state.turn_seconds=paceOf(room).human;
    state.turnDueAt=now+state.turn_seconds*1000;
  }
  return true;
}
const scryptAsync=promisify(scrypt);
async function passwordHash(password,salt){return (await scryptAsync(password,salt,32)).toString('hex');}
function gate(state,kind,ms,now){state.presentation=kind;state.presentationUntil=now+ms;state.turnDueAt=now+ms;}
function shuffleSeats(room){
  const seats=[0,1,2,3];
  for(let i=3;i>0;i--){const j=randomInt(i+1);[seats[i],seats[j]]=[seats[j],seats[i]];}
  for(const player of room.players)player.index=seats[player.index];
  room.botSeats=(room.botSeats||[]).map(index=>seats[index]).sort((a,b)=>a-b);
}
function readySeats(state,room){
  return Array.from({length:4},(_,index)=>{
    const player=room.players.find(p=>p.index===index);
    return !player||player.status!=='connected'||(state.readyUids||[]).includes(player.uid);
  });
}
function nextDeadline(state,room,now){
  const pace=paceOf(room);
  const human=room.players.some(p=>p.index===state.current&&p.status==='connected');
  const autopilot=human&&idleStreak(state)[state.current]>=AUTOPILOT_AFTER;
  state.turn_seconds=autopilot?AUTOPILOT_SECONDS:human?pace.human:state.phase==='swapping'?pace.swapBot:pace.bot;
  state.turnDueAt=now+(state.phase==='collecting'?pace.collect:state.phase==='round_end'?pace.roundEnd:state.turn_seconds*1000);
}
// Batch 9 progression: who actually started this match, seat by seat, kept
// in the secret document so a player who leaves mid-match still settles at
// the finish. Recorded after every seat shuffle at every match start, and
// the previous match's per-player progression is cleared with it.
function recordParticipants(r,secret){
  secret.matchParticipants=r.players.map(p=>({uid:p.uid,index:p.index}));
  delete r.progressionByUid;
}
// Rematch: a finished room stays for REMATCH_MS while remaining humans vote.
// All remaining humans voting yes starts immediately; at the deadline silent
// seats are pruned to bots and the voters start. Nobody is forced in: leaving
// or declining removes the seat, which a bot then fills. Returns the new
// state when a match starts, otherwise the finished state unchanged.
function startRematch(r,secret,state,now){
  if(r.status!=='finished'||!r.players.length)return state;
  const votes=new Set(r.rematchVotes||[]);
  if(!votes.size)return state;
  if(now>=(r.rematchUntil||0)){
    for(const p of [...r.players])if(!votes.has(p.uid))removeMember(r,secret,p.uid);
    if(!r.players.length)return state;
  }else if(!r.players.every(p=>votes.has(p.uid)))return state;
  if(!r.players.some(p=>p.uid===r.hostId)){r.hostId=r.players[0].uid;r.hostName=r.players[0].name;}
  // Batch 17: the rematch table wears the current host's set, including a
  // set equipped during the finished match (the seat already carries it).
  r.tableSkin=tableSkinOf(r.players.find(p=>p.uid===r.hostId)?.table);
  r.botSeats=[0,1,2,3].filter(i=>!r.players.some(p=>p.index===i));
  shuffleSeats(r);
  const names=Array.from({length:4},(_,i)=>r.players.find(p=>p.index===i)?.name||['سالم','عمر','خالد','علي'][i]);
  const next=engine.start(names,r.target,r.difficulty);next.swap_preview={};gate(next,'reveal',paceOf(r).reveal,now);
  r.status='playing';r.chat=[];r.chatCooldown={};delete r.rematchVotes;delete r.rematchUntil;
  recordParticipants(r,secret);
  return next;
}
// Catch up on scheduled deadlines after a disconnect or a throttled tab:
// each step's next deadline is based on when the step was due, not on when a
// poll happened to arrive, so a returning table does not crawl one step per
// poll. Bounded per call; the next poll continues. A presentation or round
// end created during catch-up stops the loop so the client still sees it.
function advance(state,room,now){
  if(!state||state.winner>=0)return false;
  let changed=false;
  for(let step=0;step<8;step++){
    if(state.presentation){
      if(now<state.presentationUntil)return changed;
      const due=state.presentationUntil;
      state.presentation='';state.swap_preview={};state.revision++;nextDeadline(state,room,due);changed=true;continue;
    }
    if(state.phase==='round_end'){
      const ready=readySeats(state,room).every(Boolean);
      if(now<state.turnDueAt&&!ready)return changed;
      const base=ready&&now<state.turnDueAt?now:state.turnDueAt;
      delete state.readyUids;
      state.idleStreak=[0,0,0,0];
      engine.nextRound(state);state.swap_preview={};gate(state,'reveal',paceOf(room).reveal,base);return true;
    }
    if(now<state.turnDueAt)return changed;
    const due=state.turnDueAt;
    if(state.phase==='collecting'){
      const ledCard=state.trick[state.lead];
      engine.collect(state);botReact(room,state,now,ledCard);
      nextDeadline(state,room,due);changed=true;
      if(state.phase==='round_end'||state.winner>=0)return true;
      continue;
    }
    const a=engine.ai(state,state.current),before=[...state.exposed],p=state.current;
    // Only a full human budget expiring counts toward autopilot: a bot-paced
    // deadline (seat was disconnected when it was set) and the short
    // autopilot budget itself never do. Catch-up steps use their virtual due
    // times, so each genuinely missed turn counts exactly once.
    if(room.players.some(pl=>pl.index===p)&&state.turn_seconds>=paceOf(room).human)idleStreak(state)[p]++;
    engine.act(state,p,a.action,a.value);
    if(a.action==='swap'){state.swap_preview={king:p,target:a.value,before};gate(state,'swap_result',paceOf(room).swapResult,due);return true;}
    nextDeadline(state,room,due);changed=true;
  }
  return changed;
}
function reply(room,state,uid,now){
  const p=room.players.find(p=>p.uid===uid);if(!p)fail('permission-denied','لست عضوًا في الغرفة');
  let view={autopilot:[false,false,false,false]};
  if(state){view=engine.view(state,p.index);view.presentation_remaining=Math.max(0,(state.presentationUntil-now)/1000);view.turn_remaining=Math.max(0,(state.turnDueAt-now)/1000);view.humans=Array.from({length:4},(_,i)=>room.players.some(p=>p.index===i&&p.status==='connected'));view.autopilot=autopilotSeats(state);if(state.presentation){view.legal=[];view.available_bids=[];}
    // The client renders last_trick, trap, results and hand_counts only; sending full history on every poll wastes bandwidth.
    delete view.history;delete view.played;delete view.round_start_scores;delete view.idleStreak;
    if(room.status==='finished'){view.hand=[];view.legal=[];view.available_bids=[];}}
  if(state?.phase==='round_end'&&state.winner<0){view.ready_seats=readySeats(state,room);delete view.readyUids;}
  const out={room:{...publicRoom(room),code:room.code,stickers:stickerView(room._id,now),reactions:reactionView(room._id,now),chat:(room.chat||[]).filter(message=>!message.bot||now-message.at<=10000)},view,serverTime:now};
  if(room.status==='finished'){
    // Only the seat owner's own progression, never the whole map.
    if(room.progressionByUid?.[uid])view.progression={...room.progressionByUid[uid]};
    out.room.rematchVotes=[...(room.rematchVotes||[])];
    out.room.rematchUntil=room.rematchUntil||0;
    out.room.rematchOpen=now<(room.rematchUntil||0);
  }
  return out;
}
// Batch 13 spectator view, built field by field from what is already
// public at the table: seats, scores, announced bids, the cards played in
// the current and previous trick, and hand sizes. Hands, exposed cards,
// swap previews, legal moves, available bids, chat, member/kicked lists,
// progression and player uids never enter it. The engine message is also
// excluded: a swap message names the exposed cards, which are still in
// hands. A second account watching its own match learns nothing new.
function spectatorView(room,state,now,spectators){
  const seats=Array.from({length:4},(_,index)=>{
    const p=(room.players||[]).find(player=>player.index===index);
    return p?{index,name:p.name,avatar:p.avatar,...cosmetics(p),country:p.country||'',
      human:true,status:p.status||'connected'}
      :{index,name:state.names?.[index]||'بوت',avatar:'avatar_1',frame:'',effect:'',table:'',
        country:'',human:false,status:'connected'};
  });
  const view={phase:state.phase,round:state.round,target:state.target,
    scores:[...state.scores],bids:[...state.bids],taken:[...state.taken],
    trick:[...state.trick],last_trick:[...state.last_trick],last_winner:state.last_winner,
    lead:state.lead,current:state.current,dealer:state.dealer,king:state.king,
    tricks:state.tricks,broken:state.broken===true,winner:state.winner,
    hand_counts:state.hands.map(hand=>hand.length),names:[...state.names],
    trap:[...(state.trap||[-1,-1])],
    results:(state.results||[]).map(r=>({player:r.player,bid:r.bid,taken:r.taken,change:r.change,score:r.score})),
    humans:seats.map(seat=>seat.human&&seat.status==='connected'),
    autopilot:Array.isArray(state.idleStreak)&&state.idleStreak.length===4
      ?state.idleStreak.map(n=>n>=AUTOPILOT_AFTER):[false,false,false,false],
    presentation:state.presentation||'',
    presentation_remaining:Math.max(0,((state.presentationUntil||0)-now)/1000),
    turn_remaining:Math.max(0,((state.turnDueAt||0)-now)/1000),
    revision:state.revision};
  return {spectating:true,pollAfterMs:SPECTATOR_POLL_MS,serverTime:now,
    room:{_id:room._id,hostName:room.hostName,status:room.status,isPublic:true,locked:false,
      mode:room.mode,target:room.target,difficulty:room.difficulty,tableSkin:tableSkinOf(room.tableSkin),
      pace:room.pace==='fast'?'fast':'normal',players:seats.filter(seat=>seat.human),
      seats,botSeats:[...(room.botSeats||[])],spectators,stickers:stickerView(room._id,now,true),reactions:reactionView(room._id,now,true),
      createdAt:room.createdAt.toMillis(),updatedAt:room.updatedAt.toMillis(),
      expiresAt:room.expiresAt.toMillis()},
    view};
}
function createService(rawDb, clock=Date.now, notifications, options={}){
  // Batch 11: every Firestore operation in this process is counted toward
  // the free-plan budget estimate; server.js shares one quota across
  // service/admin/maintenance/http, tests get their own.
  const quota=options.quota||createQuota({clock,limits:options.quotaLimits});
  const db=wrapDb(rawDb,quota);
  void quota.attach(db);
  // Batch 39 direct Web Push: invites and friend requests only, disabled
  // until VAPID env keys exist on Render. Tests inject a fake sender.
  const push=options.pushSender||createPushSender({db,clock,env:options.pushEnv});
  // shortcut: single-instance memory limits reset on restart; share counters before scaling out.
  const rateLimits=new Map();
  // shortcut: five-second snapshots bound cross-instance staleness; use shared invalidation before scaling out.
  const pollCache=new Map();
  // shortcut: one shared leaderboard snapshot per minute keeps Firestore reads low on Spark.
  let leaderboardCache=null;
  // shortcut: usage counters are per process and reset on restart; they inspect cost, they are not billing.
  const stats={pollHits:0,pollSnapshots:0,roomWrites:0,mutations:0};
  // Room presence lives in process memory (single instance, as rateLimits
  // already assume); Firestore only gets a partial updatedAt touch every
  // 2.5 minutes per room so maintenance never deletes a live room. The
  // persisted secret.presence remains a restart fallback via Math.max.
  const roomPresence=new Map(); // roomId -> Map(uid -> {at,latencyMs,latencyAt})
  // Batch 18 code guessing: per-player failed code attempts in memory only
  // (zero Firestore writes). 8 failures in 10 minutes cool the player down
  // for 5 minutes; a successful code join clears the entry. Resets on
  // restart, like rateLimits above.
  const codeGuesses=new Map(); // uid -> {times:[],blockedUntil}
  // Batch 20 sticker flood gate, memory only: 1.5s between stickers and
  // at most 4 per rolling 20s per player, plus a per-room bot budget.
  const stickerGate=new Map(); // uid -> [at,...]
  const botStickerAt=new Map(); // roomId -> at
  const botReactionAt=new Map(); // roomId -> at
  function noteCodeFailure(uid,now){
    let entry=codeGuesses.get(uid);
    if(!entry){entry={times:[],blockedUntil:0};codeGuesses.set(uid,entry);
      while(codeGuesses.size>10000)codeGuesses.delete(codeGuesses.keys().next().value);}
    entry.times=entry.times.filter(at=>now-at<600000);
    entry.times.push(now);
    if(entry.times.length>=8){entry.blockedUntil=now+300000;entry.times=[];}
  }
  // Live playing rooms (batch 10): entry {id,r,secret,state,dirtyRoom,
  // dirtySecret,lastCheckpointAt,lastAccess,busy}. Single Render instance,
  // same assumption as rateLimits/presence above; a second instance would
  // need shared state before this cache could stay authoritative.
  const liveRooms=new Map(), roomQueues=new Map(), loadMiss=new Map();
  // Batch 13 presence: last authenticated operation per user, memory only.
  // No presence writes and no profile reads for the friends list; the hub
  // heartbeat (3 min) and room polls keep it fresh inside ONLINE_MS.
  // Accuracy limit: after a restart everyone reads offline until their
  // next operation or heartbeat, and in_match only covers rooms live in
  // this process (a playing room nobody has polled since restart reads
  // as plain online/offline until a member or spectator loads it).
  const lastActivityByUid=new Map();
  // Spectator sessions per room: roomId -> Map(uid -> {at,checkedAt,
  // denied,payload}). Memory only, zero Firestore writes; a session that
  // stops polling expires after SPECTATOR_TTL_MS.
  const spectatorRooms=new Map();
  let spectateListCache=null;
  const userInFlight=new Map(), deletionCache=new Map();
  let creationWindow={minute:-1,count:0};
  const serviceStartedAt=clock();
  const clone=value=>value instanceof Timestamp?value:Array.isArray(value)?value.map(clone)
    :value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,clone(v)])):value;
  const liveFallback=()=>{const e=new Error('live room fallback');e.liveFallback=true;return e;};
  let lastActivityAt=0;
  const ref=p=>db.doc(p);
  function notePresence(roomId,uid,now,latencyMs){
    let room=roomPresence.get(roomId);
    if(!room){room=new Map();roomPresence.set(roomId,room);}
    const entry=room.get(uid)||{};
    entry.at=now;
    if(latencyMs>0){entry.latencyMs=latencyMs;entry.latencyAt=now;}
    room.set(uid,entry);
    roomPresence.delete(roomId);roomPresence.set(roomId,room);
    // Hard cap, oldest first: presence is a cache, never worth OOM.
    while(roomPresence.size>512)roomPresence.delete(roomPresence.keys().next().value);
  }
  function presenceAt(roomId,secret,uid){
    return Math.max(secret?.presence?.[uid]||0,roomPresence.get(roomId)?.get(uid)?.at||0);
  }
  function noteActivity(uid,now){
    lastActivityByUid.delete(uid);lastActivityByUid.set(uid,now);
    while(lastActivityByUid.size>10000)lastActivityByUid.delete(lastActivityByUid.keys().next().value);
  }
  // Friend/self presence for display: 'in_match' from live rooms,
  // 'online' from recent activity (or a fresh profile heartbeat when the
  // caller already read that profile), else 'offline'. spectateRoomId is
  // only set for a public unlocked playing table the caller may watch;
  // the spectate op re-checks blocks and kicks at admission.
  function presenceFor(targetUid,now,callerUid,callerProfile,fallbackOnline=false){
    for(const entry of liveRooms.values()){
      const r=entry.r;
      if(r.status!=='playing'||!r.memberUids.includes(targetUid))continue;
      const watchable=r.isPublic===true&&!r.locked&&callerUid!==targetUid&&
        !r.memberUids.includes(callerUid)&&!(r.kickedUids||[]).includes(callerUid)&&
        !(callerProfile&&hasBlocked(callerProfile,targetUid));
      return {presence:'in_match',spectateRoomId:watchable?r._id:''};
    }
    const online=fallbackOnline||now-(lastActivityByUid.get(targetUid)||0)<=ONLINE_MS;
    return {presence:online?'online':'offline',spectateRoomId:''};
  }
  const withPresence=(item,targetUid,now,callerUid,callerProfile,fallbackOnline)=>{
    const {presence,spectateRoomId}=presenceFor(targetUid,now,callerUid,callerProfile,fallbackOnline);
    return {...item,presence,status:presence==='offline'?'offline':'online',spectateRoomId};
  };
  function spectatorCount(roomId,now){
    const room=spectatorRooms.get(roomId);if(!room)return 0;
    let count=0;
    for(const [spectator,session] of room){
      if(now-session.at>SPECTATOR_TTL_MS)room.delete(spectator);
      else if(!session.denied)count++;
    }
    if(!room.size)spectatorRooms.delete(roomId);
    return count;
  }
  function pollSnapshot(roomId,now){
    const cached=pollCache.get(roomId);
    if(cached&&now<cached.until){stats.pollHits++;return cached.promise;}
    stats.pollSnapshots++;
    const entry={until:now+5000,promise:db.runTransaction(async tx=>{
      const docs=await tx.getAll(ref(`rooms/${roomId}`),ref(`roomSecrets/${roomId}`));
      if(!docs[0].exists)docs.push(await tx.get(ref(`roomResults/${roomId}`)));
      return docs;
    },{readOnly:true})};
    pollCache.delete(roomId);
    if(pollCache.size>=256)pollCache.delete(pollCache.keys().next().value);
    pollCache.set(roomId,entry);
    entry.promise.catch(()=>{if(pollCache.get(roomId)===entry)pollCache.delete(roomId);});
    return entry.promise;
  }
  // Serialize every operation on one room so concurrent polls/moves/chat
  // can never interleave on the in-memory state (the Firestore transaction
  // used to provide this; the lock replaces it for cached rooms and also
  // orders cache flushes against normal-path room operations).
  const ROOM_QUEUE_CAP=48;
  function runLocked(roomId,fn){
    const queue=roomQueues.get(roomId)||{tail:Promise.resolve(),depth:0};
    // A flooded room rejects cheaply instead of queueing promises forever;
    // other rooms keep their own locks and are unaffected.
    if(queue.depth>=ROOM_QUEUE_CAP)fail('resource-exhausted','الغرفة مشغولة؛ أعد المحاولة');
    queue.depth++;
    const result=queue.tail.catch(()=>{}).then(fn);
    queue.tail=result.catch(()=>{});
    roomQueues.set(roomId,queue);
    queue.tail.then(()=>{queue.depth--;if(!queue.depth&&roomQueues.get(roomId)===queue)roomQueues.delete(roomId);});
    return result;
  }
  async function checkpoint(entry,now){
    if(liveRooms.get(entry.id)!==entry||(!entry.dirtyRoom&&!entry.dirtySecret))return;
    entry.secret.checkpointAt=now;
    entry.secret.state=entry.state?JSON.stringify(entry.state):'';
    entry.secret.expiresAt=stamp(now+6*HOUR);
    const roomWrite=entry.dirtyRoom||now-entry.r.updatedAt.toMillis()>150000;
    if(roomWrite){entry.r.updatedAt=stamp(now);entry.r.expiresAt=stamp(now+6*HOUR);}
    try{
      await db.runTransaction(async tx=>{
        // Admin close / maintenance / account deletion drop the entry via
        // invalidateRoom; a checkpoint that loses that race must not
        // resurrect the deleted room. The secret write also contends with
        // their transaction, so this check re-runs on any retry.
        if(liveRooms.get(entry.id)!==entry)return;
        tx.set(ref(`roomSecrets/${entry.id}`),{...entry.secret});
        if(roomWrite)tx.set(ref(`rooms/${entry.id}`),entry.r);
      });
    }catch(error){
      // The move already applied in memory; failing the player's request
      // would invite a retry against a newer revision. Stay dirty and let
      // the next operation retry the checkpoint.
      stats.checkpointErrors=(stats.checkpointErrors||0)+1;quota.noteError(error);
      return;
    }
    if(liveRooms.get(entry.id)!==entry)return;
    entry.dirtyRoom=false;entry.dirtySecret=false;entry.lastCheckpointAt=now;stats.lastCheckpointAt=now;
    stats.checkpoints=(stats.checkpoints||0)+1;
    stats.roomWrites+=roomWrite?2:1;
  }
  async function evictLive(entry,now,flush=true){
    if(flush)await checkpoint(entry,now);
    if(liveRooms.get(entry.id)===entry)liveRooms.delete(entry.id);
  }
  async function loadLive(roomId,now,docs){
    const existing=liveRooms.get(roomId);
    if(existing){existing.lastAccess=now;return existing;}
    if(!docs&&now<(loadMiss.get(roomId)||0))return null;
    const [roomDoc,secretDoc]=docs??await Promise.all([ref(`rooms/${roomId}`).get(),ref(`roomSecrets/${roomId}`).get()]);
    const r=roomDoc.data(),secret=secretDoc.data();
    const state=secret?.state?JSON.parse(secret.state):null;
    if(!roomDoc.exists||!secretDoc.exists||r.protocolVersion!==VERSION||r.status!=='playing'||
        !state||state.winner>=0||r.expiresAt.toMillis()<=now){
      if(loadMiss.size>=512)loadMiss.delete(loadMiss.keys().next().value);
      loadMiss.set(roomId,now+5000);
      return null;
    }
    // Restart restore: preserve the remaining turn/presentation budget by
    // shifting deadlines by the downtime since the checkpoint, capped so a
    // long-abandoned room still catches up instead of freezing forever.
    // Only checkpoints written by a previous process shift; a same-process
    // reload after eviction must catch up on expired deadlines normally.
    if(secret.checkpointAt&&secret.checkpointAt<serviceStartedAt){
      const shift=Math.min(Math.max(0,now-secret.checkpointAt),180000);
      if(shift){state.turnDueAt+=shift;if(state.presentationUntil)state.presentationUntil+=shift;}
    }
    const entry={id:roomId,r,secret,state,dirtyRoom:false,dirtySecret:false,
      // Legacy rooms have no checkpointAt: make the first dirty operation
      // checkpoint at once so the restore point is established.
      lastCheckpointAt:secret.checkpointAt||now-quota.checkpointMs(),lastAccess:now,busy:0};
    liveRooms.set(roomId,entry);
    if(liveRooms.size>LIVE_ROOM_CAP){
      const idle=[...liveRooms.values()].filter(e=>e!==entry&&!e.busy)
        .sort((a,b)=>a.lastAccess-b.lastAccess);
      for(const old of idle.slice(0,liveRooms.size-LIVE_ROOM_CAP))await evictLive(old,now);
    }
    return entry;
  }
  // Fake transaction for cached-room operations: room/secret reads come
  // from memory and their writes only mark the entry dirty. Any other
  // document (economy settlement, activeRooms, users) throws the fallback
  // signal; the caller checkpoints, evicts and replays the operation on
  // the normal Firestore transaction path, so economy stays atomic.
  function liveTx(entry){
    const roomPath=`rooms/${entry.id}`,secretPath=`roomSecrets/${entry.id}`;
    const snap=data=>({exists:true,id:entry.id,ref:ref(roomPath),data:()=>data});
    const read=target=>{
      if(target.path===roomPath)return snap(entry.r);
      if(target.path===secretPath)return snap(entry.secret);
      throw liveFallback();
    };
    const write=target=>{
      if(target.path===roomPath){entry.dirtyRoom=true;return;}
      if(target.path===secretPath){entry.dirtySecret=true;return;}
      throw liveFallback();
    };
    return {get:async target=>read(target),getAll:async(...refs)=>refs.map(read),
      set:write,update:write,create:write,delete:write};
  }
  const profile=async(tx,uid)=>{const s=await tx.get(ref(`users/${uid}`));if(!s.exists)fail('failed-precondition','أكمل ملفك الشخصي أولًا');const p=s.data();if(p.deleting)fail('permission-denied','الحساب قيد الحذف');if(p.uid!==uid)fail('failed-precondition','أعد مزامنة ملفك الشخصي');return p;};
  async function roomData(tx,roomId,allowMissing=false,snapshot){if(!id(roomId))fail('invalid-argument','رمز غرفة غير صالح');const [r,s]=snapshot??await tx.getAll(ref(`rooms/${roomId}`),ref(`roomSecrets/${roomId}`));if(!r.exists&&allowMissing)return null;if(!r.exists||r.data().protocolVersion!==VERSION||!s.exists)fail('not-found','الغرفة غير موجودة أو تحتاج إصدارًا أحدث');if(r.data().expiresAt.toMillis()<=clock())fail('not-found','انتهت صلاحية الغرفة');return [r.data(),s.data(),s.data().state?JSON.parse(s.data().state):null];}
  // parts selects which documents actually changed. A bot/human step only
  // changes the game state inside roomSecrets, and a waiting-room status or
  // seat change only changes rooms; writing both for either doubled the
  // Firestore write cost of every step. On the normal path this writes the
  // selected documents at once; on the live path (batch 10) the same calls
  // only mark the in-memory entry dirty and checkpoint() persists them at
  // round boundaries or every CHECKPOINT_MS.
  async function saveRoom(tx,r,secret,state,now,parts={room:true,secret:true}){
    const winnerTransition=state?.winner>=0&&r.status!=='finished';
    if(winnerTransition)parts={room:true,secret:true};
    stats.roomWrites+=(parts.room?1:0)+(parts.secret?1:0);
    const secretExpiresAt=stamp(now+(r.status==='finished'||winnerTransition?HOUR:6*HOUR));
    if(parts.room){r.updatedAt=stamp(now);r.expiresAt=secretExpiresAt;r.revision=(r.revision||0)+1;}
    if(state?.winner>=0&&r.status!=='finished'){
      // One hour, not five minutes: a winner who disconnects at the final
      // trick still sees the result and reward when they return.
      // The room stays finished for the rematch vote window; maintenance
      // stale cleanup removes it minutes later. The roomResults snapshot
      // keeps the result readable for an hour after that, as before.
      // Rewards are awarded here, once: this branch only runs on the
      // playing->finished transition, later saves see status finished.
      r.status='finished';r.expiresAt=stamp(now+HOUR);r.rematchVotes=[];r.rematchUntil=now+REMATCH_MS;
      // Everyone who started the match settles here, including a player who
      // left mid-match (their seat was bot-played to the end). Matches that
      // started before batch 9 have no recorded participants and fall back
      // to the seated players, exactly the old behavior.
      const seen=new Set(),seenSeats=new Set(),participants=[];
      for(const entry of Array.isArray(secret.matchParticipants)?secret.matchParticipants:[]){
        if(!id(entry?.uid)||!Number.isInteger(entry.index)||entry.index<0||entry.index>3||seen.has(entry.uid)||seenSeats.has(entry.index))continue;
        seen.add(entry.uid);seenSeats.add(entry.index);participants.push({uid:entry.uid,index:entry.index});
      }
      if(!participants.length)for(const p of r.players)participants.push({uid:p.uid,index:p.index});
      const seated=new Map(r.players.map(p=>[p.uid,p]));
      const docs=await tx.getAll(...participants.map(p=>ref(`users/${p.uid}`)));
      const accounts=await Promise.all(docs.map(doc=>economy(tx,db,doc.id,doc.data()||{})));
      const eligible=participants.map((p,i)=>({p,doc:docs[i],account:accounts[i]}))
        .filter(x=>x.doc.exists&&!x.doc.data().deleting);
      // Rated only with at least two human participants; a solo match
      // against bots never moves rating. Placement is by final score among
      // the human participants, ties sharing the average placement.
      const rated=eligible.length>=2,day=libyaDay(now);
      const groupKey=rated?hash(eligible.map(x=>x.p.uid).sort().join(':')):'';
      const scores=eligible.map(x=>Number.isFinite(state.scores?.[x.p.index])?state.scores[x.p.index]:0);
      const ratings=eligible.map(x=>x.account.value.rating);
      const placements=scores.map(score=>{
        const above=scores.filter(other=>other>score).length,tied=scores.filter(other=>other===score).length;
        return above+(tied+1)/2;
      });
      // Batch 12: round wins from the recorded round history (highest
      // score change of the round; ties share the round). Flawless needs
      // the full history, so a truncated/instant finish never claims it.
      const history=Array.isArray(state.history)?state.history:[];
      const roundWins=[0,0,0,0];
      for(const round of history){
        const changes=[0,1,2,3].map(seat=>round.results?.find(x=>x.player===seat)?.change);
        if(changes.some(x=>!Number.isFinite(x)))continue;
        const top=Math.max(...changes);
        changes.forEach((change,seat)=>{if(change===top)roundWins[seat]++;});
      }
      const flawlessSeat=history.length>0&&history.length===state.round&&
        roundWins[state.winner]===history.length?state.winner:-1;
      // Batch 19: all four seats as the table finished, for each eligible
      // participant's private history entry. A participant seat is human
      // even after leaving; a bot seat keeps uid '' and its state.names
      // name. A leaver's name comes from their account, a deleted or
      // deleting participant falls back to the name the table knew.
      const participantBySeat=new Map(participants.map(p=>[p.index,p.uid]));
      const nameByUid=new Map(eligible.map(x=>[x.p.uid,x.doc.data().name]));
      const seats=[0,1,2,3].map(seat=>{
        const uid=participantBySeat.get(seat)||'';
        const roomPlayer=r.players.find(p=>p.index===seat);
        const profile=eligible.find(x=>x.p.uid===uid)?.doc.data();
        return {uid,name:roomPlayer?.name||nameByUid.get(uid)
          ||state.names?.[seat]||'لاعب',human:uid!=='',
          avatar:profile?.avatar||roomPlayer?.avatar||'avatar_1',
          frame:cosmetics(profile||roomPlayer||{}).frame,effect:cosmetics(profile||roomPlayer||{}).effect,
          score:Number.isFinite(state.scores?.[seat])?Math.trunc(state.scores[seat]):0};
      });
      const progressionByUid={};
      for(let i=0;i<eligible.length;i++){
        const {p,doc,account}=eligible[i],e=account.value,current=seated.get(p.uid);
        const beforeEconomy={...e};
        // Leaving mid-match counts as a loss for wins/streak even if the
        // abandoned seat goes on to win; rating still follows the final
        // placement. Seated players keep the exact old points/gold rules.
        const won=!!current&&p.index===state.winner;
        const xp=current?(won?10:2):0;
        const gold=current&&r.players.length>=2&&current.status==='connected'?(won?20:5):0;
        e.games+=1;e.wins+=won?1:0;e.points+=xp;e.gold+=gold;
        e.winStreak=won?Math.min(100000,e.winStreak+1):0;
        e.bestWinStreak=Math.max(e.bestWinStreak,e.winStreak);
        e.bestScore=Math.min(100000,Math.max(e.bestScore,scores[i]));
        let ratingDelta=0;
        if(rated){
          const n=eligible.length,placement=placements[i];
          const actual=(n-placement)/(n-1);
          const others=ratings.filter((_,j)=>j!==i);
          const expected=1/(1+10**((others.reduce((a,b)=>a+b,0)/others.length-e.rating)/400));
          // Anti-farm: the same group on the same Libya day decays
          // 1, .5, .25, 0; a different group resets to full weight.
          const repeats=e.lastRatedKey===groupKey&&e.lastRatedDay===day?e.lastRatedCount:0;
          const factor=[1,.5,.25,0][Math.min(repeats,3)];
          ratingDelta=Math.round((n===2?24:32)*(actual-expected)*factor);
          // A sole winner/last place always moves at least one point,
          // unless the anti-farm factor already zeroed the match; ties
          // are never forced.
          if(factor>0&&placement===1)ratingDelta=Math.max(1,ratingDelta);
          if(factor>0&&placement===n)ratingDelta=Math.min(-1,ratingDelta);
          const before=e.rating;
          e.rating=Math.min(1800,Math.max(600,before+ratingDelta));
          ratingDelta=e.rating-before;
          e.ratedGames+=1;e.lastRatedKey=groupKey;e.lastRatedDay=day;e.lastRatedCount=repeats+1;
        }
        const contacts=Array.isArray(doc.data().contacts)?doc.data().contacts:[];
        const friend=eligible.some((x,j)=>j!==i&&contacts.some(c=>c?.uid===x.p.uid));
        const batch12=applyMatchProgress(e,{seated:!!current,won,roundsWon:roundWins[p.index],
          flawless:p.index===flawlessSeat,human:eligible.length>=2,friend,day},beforeEconomy);
        progressionByUid[p.uid]={xp,gold,ratingDelta,rating:e.rating,ratingTier:ratingTier(e),rank:rankView(e),
          winStreak:e.winStreak,bestScore:e.bestScore,rated,
          missionGold:batch12.missionGold,missionsCompleted:batch12.completed,
          achievementsUnlocked:batch12.unlocked};
        // Batch 19 history rides the same economy write below: this branch
        // runs once on the playing->finished transition, so re-polling or
        // re-settling a finished room never appends a second entry. Rank
        // counts every seat (bots included), ties sharing the rank; a
        // leaver is recorded honestly as left and not won, with the gold
        // and rating delta they actually settled for.
        e.history=[{at:now,won,left:!current,score:seats[p.index].score,
          rank:1+seats.filter(seat=>seat.score>seats[p.index].score).length,
          target:Number.isFinite(state.target)?state.target:r.target,
          pace:r.pace==='fast'?'fast':'normal',
          gold:gold+batch12.missionGold,ratingDelta,
          players:seats.filter((_,seat)=>seat!==p.index).map(seat=>({...seat}))},
          ...e.history].slice(0,HISTORY_MAX);
        saveEconomy(tx,doc.ref,account);
      }
      r.progressionByUid=progressionByUid;
      const result=reply(r,state,r.players[0].uid,now);
      result.room.chat=[];
      delete result.room.rematchVotes;delete result.room.rematchUntil;delete result.room.rematchOpen;delete result.room.code;
      delete result.view.progression;
      // participantSeats lets a returning leaver read their own result and
      // progression after the room itself is deleted; neither map is ever
      // returned whole (poll adds only the caller's own progression).
      tx.set(ref(`roomResults/${r._id}`),{memberUids:r.memberUids,room:result.room,view:result.view,
        progressionByUid,participantSeats:Object.fromEntries(participants.map(p=>[p.uid,p.index])),expiresAt:r.expiresAt});
      tx.set(ref(`rooms/${r._id}`),r);tx.set(ref(`roomSecrets/${r._id}`),{...secret,state:JSON.stringify(state),expiresAt:secretExpiresAt});
      return;
    }
    if(parts.room)tx.set(ref(`rooms/${r._id}`),r);
    if(parts.secret)tx.set(ref(`roomSecrets/${r._id}`),{...secret,state:state?JSON.stringify(state):'',expiresAt:secretExpiresAt});
  }
  // Leaving a finished room implicitly (create/join elsewhere) removes the
  // seat like leave does and may complete the rematch vote for the rest.
  // Callers must finish their own transaction reads before calling: this
  // reads the secret, then writes.
  async function detachFinished(tx,uid,old,now){
    const secretDoc=await tx.get(ref(`roomSecrets/${old._id}`));
    if(!secretDoc.exists)return;
    const secret=secretDoc.data(),state=secret.state?JSON.parse(secret.state):null;
    removeMember(old,secret,uid);
    old.rematchVotes=(old.rematchVotes||[]).filter(v=>v!==uid);
    roomPresence.get(old._id)?.delete(uid);
    if(!old.players.length){await removeRoom(tx,db,old._id,[uid]);return;}
    await saveRoom(tx,old,secret,startRematch(old,secret,state,now),now);
  }
  async function operate(tx,uid,op,d,now,pollDocs,notify,prepared,live){
    if(op==='presence'){
      keys(d,['online']);if(typeof d.online!=='boolean')fail('invalid-argument','حالة غير صالحة');
      // Online presence is memory-only (noteActivity in executeMain):
      // persisting heartbeats cost ~20 reads+writes/hour per idle user.
      // Going offline still writes once so profile fallbacks agree.
      if(d.online)return {status:'ok'};
      const me=await profile(tx,uid);
      tx.update(ref(`users/${uid}`),{status:'offline',lastSeen:stamp(now),updatedAt:stamp(now)});return {status:'ok'};
    }
    if(op==='ownProfile'){
      keys(d,[]);
      const user=(await tx.get(ref(`users/${uid}`))).data();
      if(user?.deleting)fail('permission-denied','الحساب قيد الحذف');
      if(user?.uid!==uid||typeof user.profileComplete!=='boolean'||!/^[A-Z0-9-]{3,32}$/.test(user.searchId??''))fail('not-found','ملف اللاعب يحتاج تهيئة');
      const account=await economy(tx,db,uid,user);
      if(!user.economy)saveEconomy(tx,ref(`users/${uid}`),account);
      return {profile:{...safeProfile(user,now,true),age:user.age||0,showAge:user.showAge===true,
        profileComplete:completeProfile(user),points:account.value.points,gold:account.value.gold,
        ...presenceFor(uid,now,uid,user,true),
        progress:progressView(account.value,now),history:historyView(account.value)}};
    }
    if(op==='profile'){
      keys(d,['name','age','country','gender','avatar','initialize','complete','showAge']);
      if(d.showAge!==undefined&&typeof d.showAge!=='boolean')fail('invalid-argument','إعداد ظهور العمر غير صالح');
      if(d.initialize!==undefined&&typeof d.initialize!=='boolean')fail('invalid-argument','طلب غير صالح');
      if(d.complete!==undefined&&typeof d.complete!=='boolean')fail('invalid-argument','طلب غير صالح');
      if(!d.initialize)validateProfileEdit(d);
      const doc=await tx.get(ref(`users/${uid}`)),old=doc.exists?doc.data():{};
      let name=d.initialize&&old.name?old.name:str(d.name??old.name??'لاعب',1,64);
      const country=d.initialize&&old.country?old.country:(d.country??old.country??'LY'),gender=d.initialize&&old.gender?old.gender:(d.gender??old.gender??'other'),avatar=d.initialize&&old.avatar?old.avatar:(d.avatar??old.avatar??'avatar_1');
      if(typeof country!=='string'||!/^[A-Z]{2}$/.test(country)||!['male','female','other'].includes(gender))fail('invalid-argument','الدولة أو الجنس غير صالح');str(avatar,1,512);name=str(name,1,64);
      // Names are persistent public identity (and the room listing shows
      // the host's name; there is no separate room name), so a profane
      // name is rejected outright, unlike chat which is masked. Only a
      // changed name is judged: an unchanged legacy name or an unrelated
      // profile edit is never blocked by the filter.
      if(name!==old.name&&containsProfanity(name))fail('invalid-argument','اختر اسمًا آخر؛ هذا الاسم يحتوي ألفاظًا غير مناسبة');
      let searchId=typeof old.searchId==='string'&&/^[A-Z0-9-]{3,32}$/.test(old.searchId)?old.searchId:`${country}-${randomBytes(5).toString('hex').toUpperCase()}`;
      let reservation=await tx.get(ref(`searchIds/${searchId}`));
      if(old.searchId===searchId&&!reservation.exists){const dup=await tx.get(db.collection('users').where('searchId','==',searchId).limit(2));if(dup.docs.some(x=>x.id!==uid))searchId=`${country}-${randomBytes(5).toString('hex').toUpperCase()}`;}
      if(reservation.exists&&reservation.data().uid!==uid)searchId=`${country}-${randomBytes(5).toString('hex').toUpperCase()}`;
      if(searchId!==old.searchId){reservation=await tx.get(ref(`searchIds/${searchId}`));if(reservation.exists&&reservation.data().uid!==uid)fail('aborted','أعد المحاولة لحجز المعرف');}
      const account=await economy(tx,db,uid,old);
      const age=d.initialize?(old.age||0):(d.age??old.age??0);
      const p={uid,name,age,showAge:d.initialize?old.showAge===true:(d.showAge??(old.showAge===true)),searchId,country,gender,avatar,...cosmetics(old),status:'online',lastSeen:stamp(now),updatedAt:stamp(now)};
      p.profileComplete=completeProfile(p);
      if(d.complete&&!p.profileComplete)fail('invalid-argument','أكمل الاسم والعمر والجنس والبلد والصورة أولًا');
      tx.set(ref(`searchIds/${searchId}`),{uid,createdAt:stamp(now)});
      tx.set(doc.ref,{...p,...(!doc.exists?{contacts:[]}:{}),economy:account.value},{merge:true});
      for(const legacy of account.legacy)tx.delete(legacy.ref);
      // Self-only reply (the caller's own edit), so history may ride here
      // exactly as in ownProfile; publicProfile never carries it.
      return {profile:{...safeProfile(p,now,true),age:p.age,showAge:p.showAge,profileComplete:p.profileComplete,points:account.value.points,gold:account.value.gold,progress:progressView(account.value,now),history:historyView(account.value)}};
    }
    if(op==='publicProfile'){
      keys(d,['uid']);if(!id(d.uid))fail('invalid-argument','معرّف لاعب غير صالح');
      const p=await profile(tx,d.uid),account=await economy(tx,db,d.uid,p);
      let relationship='self',requestId,own=p;
      if(d.uid!==uid){
        own=(await tx.get(ref(`users/${uid}`))).data()||{};
        if(hasBlocked(own,d.uid)||hasBlocked(p,uid))fail('permission-denied','الملف غير متاح');
        relationship=await hasFriend(tx,db,uid,own,d.uid)?'friends':'none';
        if(relationship==='none'){
          const incomingId=hash(`${d.uid}:${uid}`);
          const [sent,incoming]=await tx.getAll(ref(`friendRequests/${hash(`${uid}:${d.uid}`)}`),ref(`friendRequests/${incomingId}`));
          if(pendingRequest(incoming,now)){relationship='incoming';requestId=incomingId;}
          else if(pendingRequest(sent,now))relationship='pending';
        }
      }
      const {points,games,wins}=account.value,seen=presenceView(p,now);
      const progress=progressView(account.value,now);delete progress.daily;delete progress.missions;delete progress.missionsBonus;delete progress.resetsAt;
      // Exact last-seen and the search handle are friend/self data; others
      // only learn online vs offline from status.
      const full=relationship==='self'||relationship==='friends';
      // In-match presence and a watchable table are friend/self data;
      // everyone else keeps the old online/offline status only.
      const presence=full?presenceFor(d.uid,now,uid,own,seen.online)
        :{presence:seen.status,spectateRoomId:''};
      return {profile:{...safeProfile(p,now,full),...(full?{lastSeenAt:seen.lastSeenAt}:{}),...(d.uid===uid?{age:p.age}:{}),points,games,wins,...presence,progress},relationship,requestId};
    }
    if(op==='claimDaily'){
      // One gold claim per Libya day. The mutation receipt plus the
      // transaction make retries and simultaneous claims pay exactly once;
      // an already-claimed day writes no economy at all.
      keys(d,[]);
      const me=await profile(tx,uid);
      if(!completeProfile(me))fail('failed-precondition','أكمل ملف اللاعب أولًا');
      const account=await economy(tx,db,uid,me),e=account.value,day=libyaDay(now);
      if(e.dailyDay>=day&&e.dailyDay!=='')
        return {claimed:false,alreadyClaimed:true,gold:e.gold,progress:progressView(e,now)};
      e.dailyStreak=e.dailyDay===previousDay(day)?e.dailyStreak+1:1;
      e.bestDailyStreak=Math.max(e.bestDailyStreak||0,e.dailyStreak);
      e.dailyDay=day;
      const reward=dailyReward(e.dailyStreak);
      e.gold+=reward;
      saveEconomy(tx,ref(`users/${uid}`),account);
      return {claimed:true,reward,gold:account.value.gold,progress:progressView(account.value,now)};
    }
    if(['store','buyItem','equipItem'].includes(op)){
      keys(d,op==='store'?[]:op==='equipItem'?['itemId','slot']:['itemId']);const p=await profile(tx,uid);
      const account=await economy(tx,db,uid,p),wallet=account.value;
      if(op!=='store'){
        const item=CATALOG.find(item=>item.id===d.itemId);
        if(!item&&!(op==='equipItem'&&d.itemId===''))fail('invalid-argument','عنصر غير متاح');
        if(op==='buyItem'&&!wallet.owned.includes(item.id)){
          if(!Number.isSafeInteger(wallet.gold)||wallet.gold<item.price)fail('failed-precondition','رصيد الذهب غير كافٍ');
          wallet.gold-=item.price;wallet.owned.push(item.id);
          saveEconomy(tx,ref(`users/${uid}`),account);
        }
        if(op==='equipItem'){
          const slot=item?.kind??d.slot??'frame';
          if(!['frame','effect','table'].includes(slot)||(d.slot!==undefined&&d.slot!==slot))fail('invalid-argument','خانة تجهيز غير صالحة');
          // A price-0 set (classic) equips without a prior purchase.
          if(item&&item.price>0&&!wallet.owned.includes(item.id))fail('permission-denied','اشترِ القطعة أولًا');
          const active=await tx.get(ref(`activeRooms/${uid}`));
          if(active.exists){
            const roomRef=ref(`rooms/${active.data().roomId}`);
            const room=(await tx.get(roomRef)).data();
            const current=room?.protocolVersion===VERSION&&room.players.find(player=>player.uid===uid);
            // Batch 17: the host's set is the room's set while waiting, in
            // the same room update that mirrors the seat. During play or
            // the finished vote the room keeps its look; only the seat
            // changes, and a rematch picks the host's set up from the seat
            // (so a table equip is mirrored into a finished seat too).
            const skin=slot==='table'?tableSkinOf(d.itemId):null;
            const skinDue=!!current&&skin&&room.hostId===uid&&room.status==='waiting'&&tableSkinOf(room.tableSkin)!==skin;
            if(current&&(room.status!=='finished'||slot==='table')&&room.expiresAt.toMillis()>now&&(current[slot]!==d.itemId||skinDue)){
              current[slot]=d.itemId;
              tx.update(roomRef,{players:room.players,...(skinDue?{tableSkin:skin}:{}),revision:room.revision+1,updatedAt:stamp(now)});
            }
          }
          p[slot]=d.itemId;
          tx.update(ref(`users/${uid}`),{[slot]:p[slot],updatedAt:stamp(now)});
        }
      }
      return {...storeView(wallet,p),points:wallet.points};
    }
    if(op==='search'){
      keys(d,['searchId']);const searchId=str(d.searchId,3,32).toUpperCase();if(!/^[A-Z0-9-]+$/.test(searchId))fail('invalid-argument','معرّف غير صالح');
      const reservation=await tx.get(ref(`searchIds/${searchId}`));let userId=reservation.data()?.uid;
      if(!userId){const found=await tx.get(db.collection('users').where('searchId','==',searchId).limit(2));if(found.size!==1)return {profile:null};userId=found.docs[0].id;}
      if(userId===uid)return {profile:null};const [p,own]=await tx.getAll(ref(`users/${userId}`),ref(`users/${uid}`));
      if(p.exists&&(hasBlocked(own.data()||{},userId)||hasBlocked(p.data(),uid)))return {profile:null};
      return {profile:p.exists&&!p.data().deleting?{...safeProfile(p.data(),now),uid:userId}:null};
    }
    if(op==='friends'||op==='requests'||op==='invites'){
      keys(d,['cursor']);
      if(d.cursor&&!id(d.cursor))fail('invalid-argument','صفحة غير صالحة');
      let me=null;
      if(op==='friends'){
        me=await profile(tx,uid);
        const state=await contacts(tx,db,uid,me);
        if(state){
          if(!Array.isArray(me.contacts))saveContacts(tx,db,uid,state);
          const page=state.items.filter(friend=>!d.cursor||friend.uid>d.cursor).sort((a,b)=>a.uid<b.uid?-1:1).slice(0,31);
          // Presence rides on memory only: zero extra reads per page.
          const items=page.slice(0,30).filter(friend=>!hasBlocked(me,friend.uid))
            .map(friend=>withPresence({...friend,_id:friend.uid},friend.uid,now,uid,me));
          return {items,cursor:page.length>30?page[29].uid:''};
        }
      }
      const collection=op==='friends'?db.collection(`users/${uid}/friends`):db.collection(op==='requests'?'friendRequests':'roomInvites');
      let q=op==='friends'?collection:collection.where('toUid','==',uid).where('status','==','pending');q=q.orderBy('__name__');
      if(d.cursor)q=q.startAfter(d.cursor);const docs=await tx.get(q.limit(30));
      let items=docs.docs.map(x=>({...x.data(),_id:x.id}));
      if(op==='friends'&&items.length){const profiles=await tx.getAll(...items.map(x=>ref(`users/${x.uid}`)));items=items.map((f,i)=>profiles[i].exists?{...safeProfile(profiles[i].data(),now,true),uid:f.uid,_id:f._id}:f);
        items=items.filter(friend=>!hasBlocked(me,friend.uid))
          .map(friend=>withPresence(friend,friend.uid,now,uid,me));}
      if(op==='requests')items=items.filter(x=>x.createdAt?.toMillis()>now-7*24*HOUR&&(!x.expiresAt||x.expiresAt.toMillis()>now));
      if(op==='invites')items=items.filter(x=>x.expiresAt?.toMillis()>now);
      return {items:items.map(x=>({...x,createdAt:x.createdAt?.toMillis()||0,updatedAt:x.updatedAt?.toMillis()||0,expiresAt:x.expiresAt?.toMillis()||0})),cursor:docs.size===30?docs.docs.at(-1).id:''};
    }
    if(op==='social'){
      // One read for the friends/invites screens and the home badge:
      // incoming and outgoing friend requests and room invites, newest
      // first, each list capped at 30 (counts are the capped lengths).
      // Incoming uses the existing toUid+status indexes; outgoing is a
      // single-field fromUid query filtered in memory, so no new index
      // has to be deployed. Senders/recipients the caller blocked are
      // hidden. Typical cost is 1 profile read plus the pending docs
      // themselves; zero writes.
      keys(d,[]);
      const me=await profile(tx,uid);
      const pendingInvite=doc=>doc.data()?.status==='pending'&&doc.data().expiresAt?.toMillis()>now;
      const byNewest=(a,b)=>b.createdAt-a.createdAt;
      const requestItem=(doc,outgoing)=>{
        const x=doc.data();
        return outgoing
          ?{_id:doc.id,toUid:x.toUid,toName:x.toName||'لاعب',toAvatar:x.toAvatar||'avatar_1',
            toCountry:x.toCountry||'',toFrame:validCosmetic(x.toFrame||x.frame,'frame'),toEffect:validCosmetic(x.toEffect||x.effect,'effect'),createdAt:x.createdAt?.toMillis()||0,expiresAt:x.expiresAt?.toMillis()||0}
          :{_id:doc.id,fromUid:x.fromUid,fromName:x.fromName||'لاعب',fromAvatar:x.fromAvatar||'avatar_1',
            fromCountry:x.fromCountry||'',fromFrame:validCosmetic(x.fromFrame||x.frame,'frame'),fromEffect:validCosmetic(x.fromEffect||x.effect,'effect'),fromSearchId:x.fromSearchId||'',
            createdAt:x.createdAt?.toMillis()||0,expiresAt:x.expiresAt?.toMillis()||0};
      };
      const inviteItem=(doc,outgoing)=>{
        const x=doc.data();
        return outgoing
          ?{_id:doc.id,toUid:x.toUid,toName:x.toName||'لاعب',toAvatar:x.toAvatar||'avatar_1',
            roomId:x.roomId,roomCode:x.roomCode,toFrame:validCosmetic(x.toFrame||x.frame,'frame'),toEffect:validCosmetic(x.toEffect||x.effect,'effect'),createdAt:x.createdAt?.toMillis()||0,expiresAt:x.expiresAt?.toMillis()||0}
          :{_id:doc.id,fromUid:x.fromUid,fromName:x.fromName||'لاعب',fromAvatar:x.fromAvatar||'avatar_1',
            fromFrame:validCosmetic(x.fromFrame||x.frame,'frame'),fromEffect:validCosmetic(x.fromEffect||x.effect,'effect'),
            roomId:x.roomId,roomCode:x.roomCode,createdAt:x.createdAt?.toMillis()||0,expiresAt:x.expiresAt?.toMillis()||0};
      };
      const requestsInDocs=await tx.get(db.collection('friendRequests').where('toUid','==',uid).where('status','==','pending').orderBy('__name__').limit(30));
      const requestsOutDocs=await tx.get(db.collection('friendRequests').where('fromUid','==',uid).limit(30));
      const invitesInDocs=await tx.get(db.collection('roomInvites').where('toUid','==',uid).where('status','==','pending').orderBy('__name__').limit(30));
      const invitesOutDocs=await tx.get(db.collection('roomInvites').where('fromUid','==',uid).limit(30));
      const requestsIn=requestsInDocs.docs.filter(doc=>pendingRequest(doc,now)&&!hasBlocked(me,doc.data().fromUid))
        .map(doc=>requestItem(doc,false)).sort(byNewest);
      const requestsOut=requestsOutDocs.docs.filter(doc=>pendingRequest(doc,now)&&!hasBlocked(me,doc.data().toUid))
        .map(doc=>requestItem(doc,true)).sort(byNewest);
      const invitesIn=invitesInDocs.docs.filter(doc=>pendingInvite(doc)&&!hasBlocked(me,doc.data().fromUid))
        .map(doc=>inviteItem(doc,false)).sort(byNewest);
      const invitesOut=invitesOutDocs.docs.filter(doc=>pendingInvite(doc)&&!hasBlocked(me,doc.data().toUid))
        .map(doc=>inviteItem(doc,true)).sort(byNewest);
      const counts={requestsIn:requestsIn.length,requestsOut:requestsOut.length,
        invitesIn:invitesIn.length,invitesOut:invitesOut.length};
      counts.badge=counts.requestsIn+counts.invitesIn;
      return {counts,requestsIn,requestsOut,invitesIn,invitesOut,serverTime:now};
    }
    if(op==='requestFriend'){
      keys(d,['toUid']);if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','اختر لاعبًا آخر');
      const [me,to]=await Promise.all([profile(tx,uid),profile(tx,d.toUid)]),reqId=hash(`${uid}:${d.toUid}`);
      if(hasBlocked(me,d.toUid)||hasBlocked(to,uid))fail('permission-denied','لا يمكنك إرسال طلب لهذا اللاعب');
      if(await hasFriend(tx,db,uid,me,d.toUid))return {status:'friends'};
      const [req,reverse]=await tx.getAll(ref(`friendRequests/${reqId}`),ref(`friendRequests/${hash(`${d.toUid}:${uid}`)}`));
      if(pendingRequest(reverse,now))fail('already-exists','لديك طلب وارد من هذا اللاعب؛ اقبله من الطلبات');if(pendingRequest(req,now))return {status:'pending'};
      if(req.exists&&now-req.data().createdAt.toMillis()<60000)fail('resource-exhausted','انتظر قليلًا قبل إعادة إرسال الطلب');
      tx.set(ref(`friendRequests/${reqId}`),{fromUid:uid,toUid:d.toUid,fromName:me.name,fromAvatar:me.avatar,fromSearchId:me.searchId,fromCountry:me.country,fromFrame:cosmetics(me).frame,fromEffect:cosmetics(me).effect,toName:to.name,toAvatar:to.avatar,toCountry:to.country,toFrame:cosmetics(to).frame,toEffect:cosmetics(to).effect,status:'pending',createdAt:stamp(now),expiresAt:stamp(now+7*24*HOUR)});
      notify(d.toUid,{kind:'requests',name:me.name},{push:true});return {status:'pending'};
    }
    if(op==='answerFriend'){
      keys(d,['requestId','accept','fromUid']);const reqId=id(d.requestId)?d.requestId:(id(d.fromUid)?hash(`${d.fromUid}:${uid}`):null);if(!reqId||typeof d.accept!=='boolean')fail('invalid-argument','طلب غير صالح');const r=await tx.get(ref(`friendRequests/${reqId}`)),q=r.data();
      if(!q||q.toUid!==uid)fail('permission-denied','الطلب غير متاح');
      if(q.status!=='pending')return {status:q.status};if(q.fromUid===uid||!id(q.fromUid))fail('failed-precondition','طلب غير صالح');if(!q.createdAt?.toMillis||q.createdAt.toMillis()+7*24*HOUR<now||(q.expiresAt&&q.expiresAt.toMillis()<now))fail('failed-precondition','انتهت صلاحية الطلب');
      const [a,b]=await Promise.all([profile(tx,q.fromUid),profile(tx,uid)]);
      if(d.accept&&(hasBlocked(a,uid)||hasBlocked(b,q.fromUid)))fail('permission-denied','الطلب غير متاح');
      tx.delete(r.ref);
      if(d.accept){
        for(const [own,other] of [[a,b],[b,a]]){
          const entry={uid:other.uid,name:other.name,avatar:other.avatar,...cosmetics(other),searchId:other.searchId||'',country:other.country||'',createdAt:now};
          if(Array.isArray(own.contacts)){
            const items=own.contacts.filter(friend=>friend.uid!==other.uid);
            if(items.length>=MAX_CONTACTS)fail('resource-exhausted','قائمة الأصدقاء ممتلئة');
            tx.update(ref(`users/${own.uid}`),{contacts:[...items,entry]});
          }else tx.set(ref(`users/${own.uid}/friends/${other.uid}`),{...entry,createdAt:stamp(now)});
        }
        notify(q.fromUid,{kind:'friends',name:b.name});
      }
      return {status:d.accept?'accepted':'rejected'};
    }
    if(op==='cancelFriend'){
      keys(d,['toUid']);if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','مستخدم غير صالح');
      const request=ref(`friendRequests/${hash(`${uid}:${d.toUid}`)}`);
      const own=await profile(tx,uid),sent=await tx.get(request);
      if(await hasFriend(tx,db,uid,own,d.toUid)||sent.data()?.status==='accepted')fail('failed-precondition','تم قبول الطلب؛ حدّث البروفايل لإدارة الصداقة');
      if(!sent.exists||sent.data().status!=='pending')return {status:'cancelled'};
      if(sent.data().fromUid!==uid||sent.data().toUid!==d.toUid)fail('permission-denied','الطلب غير متاح');
      tx.delete(request);notify(d.toUid,{kind:'requests'});return {status:'cancelled'};
    }
    if(op==='removeFriend'){
      keys(d,['toUid']);if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','مستخدم غير صالح');
      const ids=[hash(`${uid}:${d.toUid}`),hash(`${d.toUid}:${uid}`)];const requests=await tx.getAll(...ids.map(x=>ref(`friendRequests/${x}`)));
      const users=await tx.getAll(ref(`users/${uid}`),ref(`users/${d.toUid}`));
      for(const [i,other] of [[0,d.toUid],[1,uid]]){
        const list=users[i].data()?.contacts;
        if(Array.isArray(list)){
          if(list.some(friend=>friend.uid===other))tx.update(users[i].ref,{contacts:list.filter(friend=>friend.uid!==other)});
        }else tx.delete(ref(`users/${users[i].id}/friends/${other}`));
      }
      for(const r of requests)if(r.exists)tx.delete(r.ref);notify(d.toUid,{kind:'friends'});return {status:'removed'};
    }
    if(op==='block'||op==='unblock'||op==='blockedList'){
      keys(d,op==='blockedList'?[]:['toUid']);
      const me=await profile(tx,uid);
      if(op==='blockedList')return {items:(Array.isArray(me.blocked)?me.blocked:[]).map(b=>typeof b==='string'?{uid:b,name:'لاعب',avatar:'avatar_1',frame:'',effect:'',at:0}:{uid:b.uid,name:b.name||'لاعب',avatar:b.avatar||'avatar_1',frame:validCosmetic(b.frame,'frame'),effect:validCosmetic(b.effect,'effect'),at:b.at||0})};
      if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','اختر لاعبًا آخر');
      const current=Array.isArray(me.blocked)?me.blocked:[];
      if(op==='unblock'){
        const next=current.filter(b=>(typeof b==='string'?b:b?.uid)!==d.toUid);
        if(next.length!==current.length)tx.update(ref(`users/${uid}`),{blocked:next,updatedAt:stamp(now)});
        return {status:'unblocked'};
      }
      if(hasBlocked(me,d.toUid))return {status:'blocked'};
      if(current.length>=MAX_CONTACTS)fail('resource-exhausted','قائمة الحظر ممتلئة');
      const to=await profile(tx,d.toUid);
      // Blocking also ends the friendship both ways, or the blocked player
      // would keep friend-only profile fields and invite rights. One update
      // per document: never write the same doc twice in a transaction.
      const ownUpdate={blocked:[...current,{uid:d.toUid,name:to.name,avatar:to.avatar,frame:cosmetics(to).frame,effect:cosmetics(to).effect,at:now}],updatedAt:stamp(now)};
      if(Array.isArray(me.contacts)&&me.contacts.some(friend=>friend.uid===d.toUid))
        ownUpdate.contacts=me.contacts.filter(friend=>friend.uid!==d.toUid);
      tx.update(ref(`users/${uid}`),ownUpdate);
      if(Array.isArray(to.contacts)){
        if(to.contacts.some(friend=>friend.uid===uid))tx.update(ref(`users/${d.toUid}`),{contacts:to.contacts.filter(friend=>friend.uid!==uid)});
      }else tx.delete(ref(`users/${d.toUid}/friends/${uid}`));
      if(!Array.isArray(me.contacts))tx.delete(ref(`users/${uid}/friends/${d.toUid}`));
      return {status:'blocked'};
    }
    if(op==='pushStatus'){
      keys(d,[]);return {enabled:push.enabled,publicKey:push.publicKey};
    }
    if(op==='pushSubscribe'||op==='pushUnsubscribe'){
      if(!push.enabled)fail('failed-precondition','إشعارات الدعوات غير مفعّلة من الخادم بعد');
      const refSubs=ref(`pushSubscriptions/${uid}`);
      if(op==='pushUnsubscribe'){
        keys(d,['endpoint']);if(typeof d.endpoint!=='string'||d.endpoint.length>2048)fail('invalid-argument','اشتراك غير صالح');
        const doc=await tx.get(refSubs);
        const kept=(doc.data()?.subs||[]).filter(sub=>sub.endpoint!==d.endpoint);
        if(doc.exists&&kept.length!==(doc.data()?.subs||[]).length){
          if(kept.length)tx.update(refSubs,{subs:kept,updatedAt:stamp(now)});else tx.delete(refSubs);
        }
        return {status:'unsubscribed'};
      }
      keys(d,['subscription','oldEndpoint']);
      const sub=validateSubscription(d.subscription);
      if(!sub)fail('invalid-argument','اشتراك إشعارات غير صالح');
      if(d.oldEndpoint!==undefined&&(typeof d.oldEndpoint!=='string'||d.oldEndpoint.length>2048))fail('invalid-argument','اشتراك غير صالح');
      const me=await profile(tx,uid);
      if(me.deleting)fail('permission-denied','الحساب قيد الحذف');
      const doc=await tx.get(refSubs);
      const kept=(doc.data()?.subs||[]).map(validateSubscription).filter(Boolean)
        .filter(old=>old.endpoint!==sub.endpoint&&old.endpoint!==d.oldEndpoint);
      tx.set(refSubs,{subs:[sub,...kept].slice(0,3),updatedAt:stamp(now)});
      return {status:'subscribed'};
    }
    if(op==='report'){
      // Player report for admin review only: the reported player is never
      // notified, nothing is punished automatically, and the reply is the
      // same whether the report was stored or deduplicated, so the op
      // cannot be used to probe anyone. Bots have no profile document, so
      // the existence check also refuses bot/self/ghost targets.
      keys(d,['toUid','reason','note']);
      if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','اختر لاعبًا آخر للإبلاغ عنه');
      if(!['abuse','cheating','spam','other'].includes(d.reason))fail('invalid-argument','اختر سبب البلاغ');
      let note='';
      if(d.note!==undefined){
        if(typeof d.note!=='string'||d.note.length>200)fail('invalid-argument','ملاحظة قصيرة حتى 200 حرف');
        note=d.note.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,' ').replace(/\s+/g,' ').trim();
      }
      const me=await profile(tx,uid);
      const target=(await tx.get(ref(`users/${d.toUid}`))).data();
      if(!target||target.deleting||target.uid!==d.toUid)fail('not-found','اللاعب غير موجود');
      // One small limiter document per reporter instead of a reports
      // query: no composite index, exact counts, and reports stay rare.
      // Same reporter/target/reason within 24h is silently deduplicated;
      // at most 10 stored reports per UTC day per reporter.
      const limitRef=ref(`reportLimits/${uid}`);
      const limit=(await tx.get(limitRef)).data()||{};
      const recent=Object.fromEntries(Object.entries(limit.recent||{}).filter(([,at])=>now-at<24*HOUR));
      const key=`${d.toUid}:${d.reason}`;
      if(recent[key])return {reported:true};
      const day=new Date(now).toISOString().slice(0,10);
      const count=limit.day===day?(limit.count||0):0;
      if(count>=10)fail('resource-exhausted','وصلت حد البلاغات اليومي؛ حاول غدًا');
      recent[key]=now;
      tx.set(limitRef,{day,count:count+1,recent,expiresAt:stamp(now+48*HOUR)});
      tx.create(ref(`reports/${randomBytes(12).toString('hex')}`),{
        fromUid:uid,fromName:me.name,toUid:d.toUid,toName:target.name||'لاعب',
        reason:d.reason,note,status:'open',createdAt:stamp(now),
        expiresAt:stamp(now+180*24*HOUR)});
      return {reported:true};
    }
    if(op==='listRooms'){
      keys(d,['cursor']);let q=db.collection('rooms').where('protocolVersion','==',VERSION).where('status','==','waiting').where('isPublic','==',true).orderBy('__name__');if(d.cursor){if(!id(d.cursor))fail('invalid-argument','صفحة غير صالحة');q=q.startAfter(d.cursor);}const rooms=await tx.get(q.limit(20));return {items:rooms.docs.filter(x=>x.data().expiresAt.toMillis()>now).map(x=>{const item=publicRoom(x.data());
        // _id is v3_<code>: a locked room listed with its _id would leak
        // the invite code, so locked entries carry no id and the client
        // asks for the code instead. Unlocked rooms keep _id for the
        // one-tap roomId join.
        if(item.locked)item._id='';return item;}),cursor:rooms.size===20?rooms.docs.at(-1).id:''};
    }
    if(op==='activeRoom'){
      keys(d,[]);const a=await tx.get(ref(`activeRooms/${uid}`));if(!a.exists)return {roomId:''};const r=await tx.get(ref(`rooms/${a.data().roomId}`));return {roomId:r.exists&&r.data().protocolVersion===VERSION&&r.data().memberUids.includes(uid)&&r.data().expiresAt.toMillis()>now?r.id:''};
    }
    if(op==='createRoom'){
      keys(d,['mode','target','difficulty','isPublic','password','pace']);if(d.mode!=='FFA'||![31,61,101].includes(d.target)||![0,1,2].includes(d.difficulty)||typeof d.isPublic!=='boolean'||(d.pace!==undefined&&!['normal','fast'].includes(d.pace)))fail('invalid-argument','إعدادات غرفة غير صالحة');const password=str(d.password??'',0,64);
      if(password&&password.length<4)fail('invalid-argument','كلمة مرور الغرفة 4 أحرف على الأقل');
      const me=await profile(tx,uid),active=await tx.get(ref(`activeRooms/${uid}`));if(!completeProfile(me))fail('failed-precondition','أكمل ملف اللاعب أولًا');
      let finishedOld=null;
      if(active.exists){const old=await tx.get(ref(`rooms/${active.data().roomId}`));if(old.exists&&old.data().protocolVersion===VERSION&&old.data().memberUids.includes(uid)&&old.data().expiresAt.toMillis()>now){if(old.data().status!=='finished')fail('failed-precondition','غادر غرفتك الحالية أولًا');finishedOld=old.data();}}
      const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',bytes=randomBytes(6),code=Array.from(bytes,x=>alphabet[x%alphabet.length]).join(''),roomId=`v${VERSION}_${code}`;
      const collision=await tx.getAll(ref(`rooms/${roomId}`),ref(`roomResults/${roomId}`));
      if(collision.some(doc=>doc.exists))fail('aborted','أعد إنشاء الغرفة');
      if(finishedOld)await detachFinished(tx,uid,finishedOld,now);
      const r={_id:roomId,protocolVersion:VERSION,code,hostId:uid,hostName:me.name,status:'waiting',isPublic:d.isPublic,locked:!!password,mode:d.mode,target:d.target,difficulty:d.difficulty,pace:d.pace??'normal',tableSkin:tableSkinOf(me.table),players:[player(me,0)],botSeats:[],memberUids:[uid],revision:0,createdAt:stamp(now),updatedAt:stamp(now),expiresAt:stamp(now+6*HOUR)};
      const salt=prepared?.salt||randomBytes(16).toString('hex');
      const secret={salt,passwordHash:password?(prepared?.passwordHash||await passwordHash(password,salt)):'',presence:{[uid]:now}};
      notePresence(roomId,uid,now);
      await saveRoom(tx,r,secret,null,now);tx.set(ref(`activeRooms/${uid}`),{roomId});return reply(r,null,uid,now);
    }
    if(op==='quickMatch'){
      // One tap into a ready table. The server picks an existing public
      // waiting room matching the player's pace/difficulty/target, else
      // creates a quick room that auto-starts with bots after a short
      // deadline, so nobody waits alone. Repeat presses return the room
      // the player is already in; the whole match runs in one transaction,
      // so two players pressing together cannot overfill a seat.
      keys(d,['pace','difficulty','target','autoStartOnly']);
      if(d.autoStartOnly!==undefined&&typeof d.autoStartOnly!=='boolean')fail('invalid-argument','إعدادات مطابقة غير صالحة');
      const pace=d.pace??'normal',difficulty=d.difficulty??1,target=d.target??61;
      if(!['normal','fast'].includes(pace)||![0,1,2].includes(difficulty)||![31,61,101].includes(target))fail('invalid-argument','إعدادات مطابقة غير صالحة');
      const me=await profile(tx,uid);
      if(!completeProfile(me))fail('failed-precondition','أكمل ملف اللاعب أولًا');
      const active=await tx.get(ref(`activeRooms/${uid}`));
      let finishedOld=null;
      if(active.exists){
        const old=await tx.get(ref(`rooms/${active.data().roomId}`));
        if(old.exists&&old.data().protocolVersion===VERSION&&old.data().memberUids.includes(uid)&&old.data().expiresAt.toMillis()>now){
          if(old.data().status!=='finished'){
            const [,secret,state]=await roomData(tx,old.id);
            notePresence(old.id,uid,now);
            return {...reply(old.data(),state,uid,now),quickMatch:{matched:'resumed'}};
          }
          finishedOld=old.data();
        }
      }
      // Bounded scan, same page size as listRooms: at most 20 room reads
      // plus member profiles for examined candidates (below) and one
      // secret for the chosen room.
      const page=await tx.get(db.collection('rooms').where('protocolVersion','==',VERSION).where('status','==','waiting').where('isPublic','==',true).orderBy('__name__').limit(20));
      const candidates=page.docs.map(doc=>doc.data()).filter(r=>
        (!d.autoStartOnly||(r.quickMatch===true&&r.quickStartAt?.toMillis?.()>now))&&
        r.expiresAt.toMillis()>now&&!r.locked&&r.players.length>=1&&r.players.length<4&&
        (r.pace??'normal')===pace&&(r.difficulty??1)===difficulty&&(r.target??61)===target&&
        !(r.kickedUids||[]).includes(uid)&&!r.memberUids.some(member=>hasBlocked(me,member)))
        .sort((a,b)=>(b.quickMatch===true)-(a.quickMatch===true)||b.players.length-a.players.length||a.createdAt.toMillis()-b.createdAt.toMillis());
      // Block rule: no seated member may have blocked the seeker (the
      // seeker's own list already filtered candidates for free above).
      // Member profiles cost 1-3 reads per examined candidate, so at most
      // six candidates are examined; if all six are blocked the seeker
      // gets a fresh quick room instead of a fuller one. Worst case is
      // bounded: 20-room scan + 18 member profiles + 1 secret.
      for(const r of candidates.slice(0,6)){
        const members=await tx.getAll(...r.memberUids.map(member=>ref(`users/${member}`)));
        if(members.some(doc=>doc.exists&&hasBlocked(doc.data(),uid)))continue;
        const secretDoc=await tx.get(ref(`roomSecrets/${r._id}`));
        if(!secretDoc.exists)continue;
        const secret=secretDoc.data();
        if(finishedOld)await detachFinished(tx,uid,finishedOld,now);
        const seat=[0,1,2,3].find(i=>!r.players.some(p=>p.index===i));
        r.players.push(player(me,seat));r.botSeats=(r.botSeats||[]).filter(i=>i!==seat);r.memberUids.push(uid);
        secret.presence[uid]=now;notePresence(r._id,uid,now);
        let state=null;
        if(r.quickMatch&&r.players.length>=4){
          r.botSeats=[];shuffleSeats(r);
          const names=Array.from({length:4},(_,i)=>r.players.find(p=>p.index===i).name);
          state=engine.start(names,r.target,r.difficulty);state.swap_preview={};gate(state,'reveal',paceOf(r).reveal,now);
          r.status='playing';recordParticipants(r,secret);
        }
        const secretDue=state!==null||!secret.expiresAt||secret.expiresAt.toMillis()-now<HOUR;
        await saveRoom(tx,r,secret,state,now,{room:true,secret:secretDue});
        tx.set(ref(`activeRooms/${uid}`),{roomId:r._id});
        return {...reply(r,state,uid,now),quickMatch:{matched:'joined'}};
      }
      const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',bytes=randomBytes(6),code=Array.from(bytes,x=>alphabet[x%alphabet.length]).join(''),roomId=`v${VERSION}_${code}`;
      const collision=await tx.getAll(ref(`rooms/${roomId}`),ref(`roomResults/${roomId}`));
      if(collision.some(doc=>doc.exists))fail('aborted','أعد المحاولة');
      if(finishedOld)await detachFinished(tx,uid,finishedOld,now);
      const r={_id:roomId,protocolVersion:VERSION,code,hostId:uid,hostName:me.name,status:'waiting',isPublic:true,locked:false,mode:'FFA',target,difficulty,pace,quickMatch:true,quickStartAt:stamp(now+QUICK_START_MS),tableSkin:tableSkinOf(me.table),players:[player(me,0)],botSeats:[],memberUids:[uid],revision:0,createdAt:stamp(now),updatedAt:stamp(now),expiresAt:stamp(now+6*HOUR)};
      const secret={salt:randomBytes(16).toString('hex'),passwordHash:'',presence:{[uid]:now}};
      notePresence(roomId,uid,now);
      await saveRoom(tx,r,secret,null,now);tx.set(ref(`activeRooms/${uid}`),{roomId});
      return {...reply(r,null,uid,now),quickMatch:{matched:'created',startsAt:now+QUICK_START_MS}};
    }
    if(op==='invite'){
      keys(d,['roomId','toUid']);if(!id(d.toUid)||d.toUid===uid)fail('invalid-argument','مستلم غير صالح');const [r]=await roomData(tx,d.roomId),me=await profile(tx,uid),to=await profile(tx,d.toUid);
      if(hasBlocked(me,d.toUid)||hasBlocked(to,uid))fail('permission-denied','الدعوة غير متاحة');
      if(!r.memberUids.includes(uid)||r.status!=='waiting'||!await hasFriend(tx,db,uid,me,d.toUid))fail('permission-denied','الدعوة متاحة لأصدقاء أعضاء غرفة الانتظار');
      const inviteId=hash(`${d.roomId}:${uid}:${d.toUid}`);
      const existing=await tx.get(ref(`roomInvites/${inviteId}`));
      if(existing.data()?.status==='pending'&&existing.data().expiresAt?.toMillis()>now)return {status:'pending'};
      tx.set(existing.ref,{fromUid:uid,toUid:d.toUid,fromName:me.name,fromAvatar:me.avatar,fromFrame:cosmetics(me).frame,fromEffect:cosmetics(me).effect,toName:to.name,toAvatar:to.avatar,toFrame:cosmetics(to).frame,toEffect:cosmetics(to).effect,roomId:d.roomId,roomCode:r.code,status:'pending',createdAt:stamp(now),expiresAt:stamp(now+10*60000)});
      notify(d.toUid,{kind:'invites',name:me.name},{push:true});return {status:'pending'};
    }
    if(op==='cancelInvite'){
      // Withdraw a sent room invite; idempotent like cancelFriend, so a
      // retry after a lost response cannot fail or resurrect anything.
      keys(d,['roomId','toUid']);if(!id(d.roomId)||!id(d.toUid))fail('invalid-argument','دعوة غير صالحة');
      const invite=await tx.get(ref(`roomInvites/${hash(`${d.roomId}:${uid}:${d.toUid}`)}`));
      if(invite.exists&&invite.data().fromUid===uid&&invite.data().status==='pending'){
        tx.delete(invite.ref);notify(d.toUid,{kind:'invites'});
      }
      return {status:'cancelled'};
    }
    if(op==='joinRoom'||op==='answerInvite'){
      // Batch 18: {code} alone is full admission, locked/private included;
      // a legacy password field is accepted and ignored. {roomId} alone
      // (the room-list join button, now that the list hides codes) admits
      // only to a public unlocked room. An accepted invite is unchanged.
      keys(d,op==='joinRoom'?['code','password','roomId']:['inviteId','accept']);let invitation=null;
      let roomId,viaCode=false,viaRoomId=false;
      if(op==='answerInvite'){
        if(!id(d.inviteId)||typeof d.accept!=='boolean')fail('invalid-argument','دعوة غير صالحة');const i=await tx.get(ref(`roomInvites/${d.inviteId}`));invitation=i.data();if(!invitation||invitation.toUid!==uid||invitation.status!=='pending'||invitation.expiresAt.toMillis()<=now)fail('failed-precondition','الدعوة غير متاحة أو انتهت');
        if(!d.accept){tx.delete(i.ref);return {status:'rejected'};}roomId=invitation.roomId;
      }else if(normalizeRoomCode(d.code)){
        const code=normalizeRoomCode(d.code);
        if(!validRoomCode(code))fail('invalid-argument',CODE_FAIL);
        viaCode=true;roomId=`v${VERSION}_${code}`;
      }else if(d.roomId!==undefined){
        if(!id(d.roomId))fail('invalid-argument','غرفة غير صالحة');
        viaRoomId=true;roomId=d.roomId;
      }else fail('invalid-argument','أدخل رمز الغرفة');
      let roomEntry;
      try{roomEntry=await roomData(tx,roomId);}
      catch(error){
        // Wrong, expired and legacy codes read the same to a guesser.
        if(viaCode&&error?.code==='not-found')fail('not-found',CODE_FAIL);
        throw error;
      }
      const [r,secret,state]=roomEntry,me=await profile(tx,uid),active=await tx.get(ref(`activeRooms/${uid}`));
      if(viaRoomId&&(r.isPublic!==true||r.locked))
        fail('permission-denied','هذه الغرفة تحتاج رمز الدعوة');
      if(r.status==='finished'||state?.winner>=0)fail('failed-precondition','انتهت المباراة');
      let finishedOld=null;
      if(active.exists&&active.data().roomId!==roomId){const old=await tx.get(ref(`rooms/${active.data().roomId}`));if(old.exists&&old.data().protocolVersion===VERSION&&old.data().memberUids.includes(uid)&&old.data().expiresAt.toMillis()>now){if(old.data().status!=='finished')fail('failed-precondition','غادر غرفتك الحالية أولًا');finishedOld=old.data();}}
      if(invitation&&!r.memberUids.includes(invitation.fromUid))fail('failed-precondition','غادر صاحب الدعوة الغرفة');
      if(!r.memberUids.includes(uid)){
        if((r.kickedUids||[]).includes(uid))fail('permission-denied','طردك المضيف من هذه الغرفة');
        if(!completeProfile(me))fail('failed-precondition','أكمل ملف اللاعب أولًا');
        // A blocked player cannot enter a room with any member who
        // blocked them, not only the host (same rule for public join and
        // accepted invites). The joiner's own list rides on the profile
        // already read; seated members cost at most 3 profile reads in
        // one getAll, only on a non-member join to a joinable room.
        // Blocking someone mid-match never kicks or breaks the match:
        // this check only gates entry.
        if(r.memberUids.some(member=>hasBlocked(me,member)))fail('permission-denied','حظرك أحد أعضاء الغرفة');
        if(r.status==='playing')fail('failed-precondition','بدأت المباراة');
        if(r.status!=='waiting')fail('failed-precondition','انتهت المباراة');
        if(r.players.length>=4)fail('failed-precondition','الغرفة ممتلئة');
        const members=await tx.getAll(...r.memberUids.map(member=>ref(`users/${member}`)));
        if(members.some(doc=>doc.exists&&hasBlocked(doc.data(),uid)))fail('permission-denied','حظرك أحد أعضاء الغرفة');
        const seat=[0,1,2,3].find(i=>!r.players.some(p=>p.index===i));r.players.push(player(me,seat));r.botSeats=(r.botSeats||[]).filter(i=>i!==seat);r.memberUids.push(uid);
      }
      if(finishedOld)await detachFinished(tx,uid,finishedOld,now);
      secret.presence[uid]=now;notePresence(roomId,uid,now);await saveRoom(tx,r,secret,state,now);tx.set(ref(`activeRooms/${uid}`),{roomId});if(invitation)tx.delete(ref(`roomInvites/${d.inviteId}`));return reply(r,state,uid,now);
    }
    if(op==='chat'){
      keys(d,['roomId','text']);const raw=str(d.text,1,160);
      if(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(raw))fail('invalid-argument','اكتب رسالة قصيرة في سطر واحد');
      // Profanity is masked with stars, not rejected (see profanity.js):
      // everyone, including the sender, sees the same masked text.
      // Personal mute stays client-local and needs no server state: the
      // muted player's messages are already visible to every member, so
      // hiding them is a display choice that leaks nothing either way.
      const text=maskProfanity(raw);
      const [r,secret,state]=live?[live.r,live.secret,live.state]:await roomData(tx,d.roomId);
      notePresence(d.roomId,uid,now);
      const sender=r.players.find(p=>p.uid===uid);
      if(!sender||!r.memberUids.includes(uid))fail('permission-denied','الدردشة لأعضاء الغرفة فقط');
      // Chat stays open during the rematch vote window so the table can
      // talk while deciding; a finished room past that window is closed.
      if(r.status==='finished'&&now>=(r.rematchUntil||0))fail('failed-precondition','انتهت الغرفة');
      // Flood limit: 3s between messages plus at most 6 per rolling 30s.
      // Timestamps ride in chatCooldown (stripped from every room view);
      // legacy numeric entries normalize to a one-item list.
      const recent=value=>(Array.isArray(value)?value:[value||0]).filter(at=>at&&now-at<30000);
      const cooldown=r.chatCooldown||{},times=recent(cooldown[uid]);
      if(times.length&&now-times.at(-1)<3000)fail('resource-exhausted','انتظر ثلاث ثوانٍ بين الرسائل');
      if(times.length>=6)fail('resource-exhausted','رسائل كثيرة؛ انتظر قليلًا');
      r.chatCooldown=Object.fromEntries(r.memberUids.map(member=>[member,member===uid?[...times,now]:recent(cooldown[member])]));
      r.chat=[...(r.chat||[]),{id:randomBytes(12).toString('hex'),uid,name:sender.name,text,at:now,round:state?.round||0,phase:state?.phase||'waiting'}].slice(-12);
      r.revision++;r.updatedAt=stamp(now);
      // Chat shares the existing poll response and never rewrites cards. It
      // is a human action, so it wakes an idle seat; the state write happens
      // only when a streak actually reset, never on ordinary chat.
      tx.update(ref(`rooms/${r._id}`),{chat:r.chat,chatCooldown:r.chatCooldown,revision:r.revision,updatedAt:r.updatedAt});
      if(wakeSeat(state,r,uid,now))tx.update(ref(`roomSecrets/${r._id}`),{state:JSON.stringify(state)});
      return reply(r,state,uid,now);
    }
    if(['poll','fillBots','start','move','nextRound','readyRound','leave','rematchVote','kick'].includes(op)){
      if(op!=='poll')keys(d,op==='move'?['roomId','action','value','expectedRevision']:op==='readyRound'?['roomId','round']:op==='rematchVote'?['roomId','accept']:op==='kick'?['roomId','targetUid']:op==='fillBots'?['roomId','start']:['roomId']);
      const entry=live?[live.r,live.secret,live.state]
        :await roomData(tx,d.roomId,op==='poll'||op==='leave',pollDocs);
      if(!entry){
        if(op==='leave')return {status:'left'};
        const result=(pollDocs?.[2]??await tx.get(ref(`roomResults/${d.roomId}`))).data();
        const player=result?.room?.players?.find(player=>player.uid===uid);
        const own=result?.progressionByUid?.[uid];
        if((!player&&!own)||!result.expiresAt||result.expiresAt.toMillis()<=now)fail('not-found','الغرفة غير موجودة');
        const view={...result.view,seat:player?.index??result.participantSeats?.[uid]??result.view.seat};
        if(own)view.progression={...own};else delete view.progression;
        return {room:result.room,view,serverTime:now};
      }
      let [r,secret,state]=entry;
      // Poll snapshots are shared from cache; never mutate their objects.
      if(pollDocs){r={...r,players:r.players.map(p=>({...p}))};secret={...secret,presence:{...secret.presence}};}
      if(op==='leave'&&!r.memberUids.includes(uid))return {status:'left'};
      if(!r.memberUids.includes(uid))fail('permission-denied',(r.kickedUids||[]).includes(uid)?'طردك المضيف من الغرفة':'لم تعد عضوًا في الغرفة');
      if(op==='leave'){
        removeMember(r,secret,uid);
        r.rematchVotes=(r.rematchVotes||[]).filter(v=>v!==uid);
        roomPresence.get(d.roomId)?.delete(uid);
        if(r.players.length===0){roomPresence.delete(d.roomId);await removeRoom(tx,db,d.roomId,[uid]);}
        else {
          const active=await tx.get(ref(`activeRooms/${uid}`));
          await saveRoom(tx,r,secret,startRematch(r,secret,state,now),now);
          if(active.data()?.roomId===d.roomId)tx.delete(active.ref);
        }
        return {status:'left'};
      }
      if(op==='kick'){
        if(!id(d.targetUid))fail('invalid-argument','لاعب غير صالح');
        if(uid!==r.hostId)fail('permission-denied','المضيف فقط يطرد اللاعبين');
        // No kicking mid-match: the seat is in the game state and rewards
        // only pay members at the finish, so a host could kick the leader
        // to steal the result. A disconnected seat is bot-played anyway.
        if(r.status==='playing')fail('failed-precondition','لا يمكن الطرد أثناء اللعب؛ انتظر نهاية المباراة');
        if(d.targetUid===uid)fail('invalid-argument','لا يمكنك طرد نفسك؛ غادر الغرفة بدلًا من ذلك');
        if(!r.memberUids.includes(d.targetUid))fail('failed-precondition','اللاعب غير موجود في الغرفة');
        removeMember(r,secret,d.targetUid);
        r.rematchVotes=(r.rematchVotes||[]).filter(v=>v!==d.targetUid);
        // Kicked players cannot rejoin this room; the list is stripped from
        // every room view and capped, rooms are short-lived.
        r.kickedUids=[...(r.kickedUids||[]).filter(v=>v!==d.targetUid),d.targetUid].slice(-32);
        roomPresence.get(d.roomId)?.delete(d.targetUid);
        state=startRematch(r,secret,state,now);
        await saveRoom(tx,r,secret,state,now);
        return reply(r,state,uid,now);
      }
      if(op==='rematchVote'){
        if(r.status!=='finished')fail('failed-precondition','إعادة المباراة متاحة بعد انتهاء المباراة فقط');
        if(typeof d.accept!=='boolean')fail('invalid-argument','تصويت غير صالح');
        if(now>=(r.rematchUntil||0))fail('failed-precondition','انتهت مهلة إعادة المباراة');
        if(!d.accept){
          // Declining is leaving: the seat becomes a bot and the remaining
          // voters can start without waiting for the deadline.
          removeMember(r,secret,uid);
          r.rematchVotes=(r.rematchVotes||[]).filter(v=>v!==uid);
          roomPresence.get(d.roomId)?.delete(uid);
          if(r.players.length===0){roomPresence.delete(d.roomId);await removeRoom(tx,db,d.roomId,[uid]);}
          else {
            const active=await tx.get(ref(`activeRooms/${uid}`));
            await saveRoom(tx,r,secret,startRematch(r,secret,state,now),now);
            if(active.data()?.roomId===d.roomId)tx.delete(active.ref);
          }
          return {status:'declined'};
        }
        r.rematchVotes=[...new Set([...(r.rematchVotes||[]),uid])];
        state=startRematch(r,secret,state,now);
        await saveRoom(tx,r,secret,state,now);
        return reply(r,state,uid,now);
      }
      if(op==='poll'&&r.status==='finished'){
        notePresence(d.roomId,uid,now,d.latencyMs);
        for(const p of r.players){
          const entry=roomPresence.get(d.roomId)?.get(p.uid);
          if(entry?.latencyMs>0){p.latencyMs=entry.latencyMs;p.latencyAt=entry.latencyAt;}
          p.status=now-presenceAt(d.roomId,secret,p.uid)>45000?'disconnected':'connected';
        }
        // Deadline reached with votes pending: silent seats become bots.
        state=startRematch(r,secret,state,now);
        if(r.status==='playing'){
          if(pollDocs)return null;
          await saveRoom(tx,r,secret,state,now);
          if(!r.memberUids.includes(uid))return {status:'left'};
        }
        return reply(r,state,uid,now);
      }
      let changed=state?.winner>=0,roomChanged=false,secretChanged=false,stateChanged=changed;
      // Presence is memory-only now: recording it never writes Firestore.
      // Disconnect threshold (45s), waiting-seat pruning (120s) and host
      // transfer keep their exact previous timing on effective presence.
      notePresence(d.roomId,uid,now,op==='poll'?d.latencyMs:0);
      for(const p of r.players){
        const entry=roomPresence.get(d.roomId)?.get(p.uid);
        if(entry?.latencyMs>0){p.latencyMs=entry.latencyMs;p.latencyAt=entry.latencyAt;}
        const status=now-presenceAt(d.roomId,secret,p.uid)>45000?'disconnected':'connected';
        if(p.status!==status){p.status=status;changed=true;roomChanged=true;}
      }
      if(r.status==='waiting'){
        const remaining=r.players.filter(p=>p.uid===uid||now-presenceAt(d.roomId,secret,p.uid)<120000);
        if(remaining.length!==r.players.length){
          // A waiting room can outlive many join/leave cycles; drop presence and
          // cooldown entries for seats that were pruned so the maps stay small.
          const keep=new Set(remaining.map(p=>p.uid));
          for(const member of Object.keys(secret.presence))if(!keep.has(member))delete secret.presence[member];
          for(const member of [...(roomPresence.get(d.roomId)?.keys()||[])])if(!keep.has(member))roomPresence.get(d.roomId).delete(member);
          for(const member of Object.keys(r.chatCooldown||{}))if(!keep.has(member))delete r.chatCooldown[member];
          r.players=remaining;r.memberUids=remaining.map(p=>p.uid);changed=true;roomChanged=true;secretChanged=true;
        }
      }
      // A live room touches updatedAt/expiresAt at most every 2.5 minutes
      // (two partial writes) instead of two full writes per player per 30s.
      const touchDue=r.status!=='finished'&&now-r.updatedAt.toMillis()>150000;
      if(!r.players.some(p=>p.uid===r.hostId&&p.status==='connected')){
        const leader=r.players.find(p=>p.status==='connected');
        if(leader){r.hostId=leader.uid;r.hostName=leader.name;if(r.status==='waiting')r.tableSkin=tableSkinOf(leader.table);changed=true;roomChanged=true;}
      }
      // Quick-match rooms start themselves: at four humans at once, or at
      // the deadline with bots filling empty seats, driven by any member's
      // poll (server-authoritative, no extra writes while waiting). A room
      // nobody polls never starts and expires by maintenance as before.
      if(r.quickMatch&&r.status==='waiting'&&(r.players.length>=4||now>=(r.quickStartAt?.toMillis?.()||Infinity))){
        r.botSeats=[0,1,2,3].filter(i=>!r.players.some(p=>p.index===i));
        shuffleSeats(r);
        const names=Array.from({length:4},(_,i)=>r.players.find(p=>p.index===i)?.name||['سالم','عمر','خالد','علي'][i]);
        state=engine.start(names,r.target,r.difficulty);state.swap_preview={};gate(state,'reveal',paceOf(r).reveal,now);
        r.status='playing';recordParticipants(r,secret);changed=true;roomChanged=true;stateChanged=true;
      }
      // advance() mutates the game state, and bot reactions also append to
      // room.chat; only the latter needs the rooms document written.
      const advanceRoom=()=>{
        const reactionAt=r.botReaction?.at;
        const advanced=advance(state,r,now);
        if(advanced){stateChanged=true;if(r.botReaction?.at!==reactionAt)roomChanged=true;}
        return advanced;
      };
      // One shared start path for the manual start key and batch 30's
      // one-press fill+start, so both shuffle, deal and record identically.
      const beginMatch=()=>{
        shuffleSeats(r);
        const names=Array.from({length:4},(_,i)=>r.players.find(p=>p.index===i)?.name||['سالم','عمر','خالد','علي'][i]);state=engine.start(names,r.target,r.difficulty);state.swap_preview={};gate(state,'reveal',paceOf(r).reveal,now);r.status='playing';recordParticipants(r,secret);changed=true;roomChanged=true;stateChanged=true;
      };
      if(op==='fillBots'){
        if(d.start!==undefined&&typeof d.start!=='boolean')fail('invalid-argument','طلب غير صالح');
        if(uid!==r.hostId)fail('permission-denied','المضيف فقط يضيف البوتات');
        // Batch 30: fill+start is one atomic press. A retry after a lost
        // response (client retries the same body) finds the match already
        // playing and converges to success instead of an error toast over
        // the table; plain fillBots keeps its old already-started error.
        if(r.status!=='waiting'&&!(d.start===true&&r.status==='playing'))fail('failed-precondition','بدأت المباراة بالفعل');
        if(r.status==='waiting'){
          const seats=[0,1,2,3].filter(i=>!r.players.some(p=>p.index===i));
          if(JSON.stringify(seats)!==JSON.stringify(r.botSeats||[])){r.botSeats=seats;changed=true;roomChanged=true;}
          if(d.start===true)beginMatch();
        }
      }else if(op==='start'){
        if(uid!==r.hostId)fail('permission-denied','المضيف فقط يبدأ المباراة');if(r.status!=='waiting')fail('failed-precondition','بدأت المباراة بالفعل');
        if([0,1,2,3].some(i=>!r.players.some(p=>p.index===i)&&!(r.botSeats||[]).includes(i)))fail('failed-precondition','انتظر اكتمال اللاعبين أو استكمل المقاعد ببوتات أولًا');
        beginMatch();
      }else if(op==='move'){
        if(!state||r.status!=='playing'||state.presentation||!Number.isInteger(d.expectedRevision)||d.expectedRevision!==state.revision||now>=state.turnDueAt)fail('failed-precondition','تغيّر الدور؛ انتظر تحديث الطاولة');
        const p=r.players.find(p=>p.uid===uid).index,before=[...state.exposed];if(!engine.act(state,p,d.action,d.value))fail('invalid-argument','هذه الحركة غير مسموحة في دورك');
        wakeSeat(state,r,uid,now);
        if(d.action==='swap'){state.swap_preview={king:p,target:d.value,before};gate(state,'swap_result',paceOf(r).swapResult,now);}else nextDeadline(state,r,now);changed=true;stateChanged=true;
      }else if(op==='readyRound'||op==='nextRound'){
        if(!state||r.status!=='playing'||state.winner>=0)fail('failed-precondition','انتهت المباراة');
        if(state.phase!=='round_end'||(op==='readyRound'&&d.round!==state.round))return reply(r,state,uid,now);
        state.readyUids??=[];
        if(!state.readyUids.includes(uid)){state.readyUids.push(uid);state.revision++;changed=true;stateChanged=true;}
        if(wakeSeat(state,r,uid,now)){changed=true;stateChanged=true;}
        changed=advanceRoom()||changed;
      }else changed=advanceRoom()||changed;
      // The secret document only needs an expiry refresh long before it
      // lapses; room-only saves must not let it expire under a live room.
      const secretExpiryDue=!secret.expiresAt||secret.expiresAt.toMillis()-now<HOUR;
      if((changed||touchDue)&&pollDocs)return null;
      if(changed)await saveRoom(tx,r,secret,state,now,{
        room:roomChanged||touchDue,
        secret:stateChanged||secretChanged||secretExpiryDue});
      else if(touchDue){
        stats.roomWrites+=secretExpiryDue?2:1;
        r.updatedAt=stamp(now);r.expiresAt=stamp(now+6*HOUR);
        tx.update(ref(`rooms/${r._id}`),{updatedAt:r.updatedAt,expiresAt:r.expiresAt});
        if(secretExpiryDue)tx.update(ref(`roomSecrets/${r._id}`),{expiresAt:r.expiresAt});
      }
      return reply(r,state,uid,now);
    }
    fail('invalid-argument','عملية غير معروفة');
  }
  const readOps=new Set(['poll','search','friends','requests','invites','social','spectate','spectateRooms','spectateLeave','listRooms','activeRoom','presence','ownProfile','publicProfile','store','leaderboard','blockedList','pushStatus']);
  // Mutations that are safe to repeat without an idempotency receipt, so a
  // client retry after a lost response cannot double-apply them:
  // move is guarded by expectedRevision (a retry fails precondition and the
  // client re-polls), fillBots/readyRound/nextRound converge to the same
  // state, leave of a non-member returns left, joinRoom of a member is a
  // rejoin, and cancel/removeFriend delete already-deleted relations.
  // Economy, gold, purchases, room creation, chat and admin-adjacent
  // operations keep their receipts.
  const receiptlessOps=new Set(['move','fillBots','readyRound','nextRound','leave','joinRoom','cancelFriend','cancelInvite','removeFriend','quickMatch','sticker','react','pushSubscribe','pushUnsubscribe']);
  // Batch 13 spectating. Read-only and seatless: the spectator never
  // advances the game, chats, votes or writes anything; member polls
  // remain the only clock. Admission checks blocks in both directions
  // (caller profile plus seated profiles, at most 5 reads) and re-checks
  // every 60s, so a block during spectating ends it within a minute.
  // Steady-state polls on a live room cost zero Firestore reads/writes.
  async function executeSpectate(uid,d){
    keys(d,['roomId']);if(!id(d.roomId))fail('invalid-argument','رمز غرفة غير صالح');
    const now=clock(),roomId=d.roomId;
    let room=spectatorRooms.get(roomId);
    let session=room?.get(uid);
    if(session&&now-session.at> SPECTATOR_TTL_MS){room.delete(uid);session=undefined;}
    if(session?.denied&&now-session.checkedAt<60000){
      session.at=now;fail('permission-denied','هذه الطاولة غير متاحة للمشاهدة');
    }
    if(session?.payload&&now-session.at<1000)return clone(session.payload);
    let entry=liveRooms.get(roomId),r,state;
    if(entry){r=entry.r;state=entry.state;}
    else{
      // Shared 5s snapshot bounds cold-room reads across all spectators.
      const docs=await pollSnapshot(roomId,now);
      if(!docs[0].exists)fail('not-found','الغرفة غير موجودة');
      r=docs[0].data();
      const secret=docs[1]?.data();
      state=secret?.state?JSON.parse(secret.state):null;
      if(r.status==='playing'&&state&&state.winner<0){
        entry=await loadLive(roomId,clock(),docs);
        if(entry){r=entry.r;state=entry.state;}
      }
    }
    if(r.protocolVersion!==VERSION||r.expiresAt.toMillis()<=now)fail('not-found','الغرفة غير موجودة');
    // Private and password-locked tables are never spectatable, friend
    // or not; the same message covers blocks and kicks below.
    if(r.isPublic!==true||r.locked)fail('permission-denied','هذه الطاولة غير متاحة للمشاهدة');
    if(r.memberUids.includes(uid))fail('permission-denied','أنت لاعب في هذه الطاولة');
    if((r.kickedUids||[]).includes(uid))fail('permission-denied','هذه الطاولة غير متاحة للمشاهدة');
    if(r.status==='waiting')fail('failed-precondition','لم تبدأ المباراة بعد');
    if(!state||(r.status!=='playing'&&r.status!=='finished'))fail('not-found','الغرفة غير موجودة');
    if((!session||session.denied)&&spectatorCount(roomId,now)>=MAX_SPECTATORS)
      fail('resource-exhausted','الطاولة ممتلئة بالمشاهدين؛ حاول لاحقًا');
    if(!session||session.denied||now-session.checkedAt>=60000){
      const profiles=await db.getAll(ref(`users/${uid}`),...r.memberUids.map(member=>ref(`users/${member}`)));
      const me=profiles[0].data();
      if(!me||me.deleting||me.uid!==uid)fail('permission-denied','الملف غير متاح');
      const blocked=r.memberUids.some(member=>hasBlocked(me,member))||
        profiles.slice(1).some(doc=>doc.exists&&hasBlocked(doc.data(),uid));
      // spectatorCount may have pruned and unregistered the old map
      // while expiring sessions; always register the map we write into.
      if(!room||spectatorRooms.get(roomId)!==room){
        room=room||new Map();spectatorRooms.set(roomId,room);
        while(spectatorRooms.size>512)spectatorRooms.delete(spectatorRooms.keys().next().value);
      }
      if(blocked){
        room.set(uid,{at:now,checkedAt:now,denied:true,payload:null});
        fail('permission-denied','هذه الطاولة غير متاحة للمشاهدة');
      }
      session={at:now,checkedAt:now,denied:false,payload:null};
      room.set(uid,session);
    }
    session.at=now;
    session.payload=spectatorView(r,state,now,spectatorCount(roomId,now));
    return clone(session.payload);
  }
  async function executeSpectateRooms(uid,d){
    // Watchable tables: one bounded scan on the existing rooms index
    // (protocol+status+isPublic), shared for 10s across callers, then
    // filtered per caller. A member who blocked the caller is only
    // caught at spectate admission, which re-checks both directions.
    keys(d,[]);
    const now=clock();
    const me=(await ref(`users/${uid}`).get()).data();
    if(!me||me.deleting||me.uid!==uid)fail('permission-denied','الملف غير متاح');
    if(!spectateListCache||now>=spectateListCache.until){
      const docs=await db.collection('rooms').where('protocolVersion','==',VERSION)
        .where('status','==','playing').where('isPublic','==',true).orderBy('__name__').limit(20).get();
      spectateListCache={until:now+10000,rooms:docs.docs.map(doc=>doc.data())};
    }
    const items=spectateListCache.rooms
      .filter(r=>r.expiresAt.toMillis()>now&&!r.locked&&!r.memberUids.includes(uid)&&
        !(r.kickedUids||[]).includes(uid)&&!r.memberUids.some(member=>hasBlocked(me,member)))
      .map(r=>({roomId:r._id,hostName:r.hostName,target:r.target,difficulty:r.difficulty,
        pace:r.pace==='fast'?'fast':'normal',tableSkin:tableSkinOf(r.tableSkin),humans:r.players.length,
        players:r.players.map(p=>({index:p.index,name:p.name,avatar:p.avatar,...cosmetics(p),country:p.country||''})),
        spectators:spectatorCount(r._id,now),updatedAt:r.updatedAt.toMillis()}));
    return {items,serverTime:now,pollAfterMs:10000};
  }
  // Batch 20: a sticker never touches Firestore. Membership/status come
  // from the live entry or the shared 5s poll snapshot (bounded reads,
  // usually zero while playing), the sticker itself rides memory and the
  // ordinary poll/spectate replies. No receipt: a retry may repeat one
  // friendly sticker, bounded by the flood gate below.
  async function executeSticker(uid,d){
    keys(d,['roomId','sticker']);
    if(!id(d.roomId))fail('invalid-argument','رمز غرفة غير صالح');
    if(!STICKERS.has(d.sticker))fail('invalid-argument','ملصق غير معروف');
    const now=clock(),roomId=d.roomId;
    const entry=liveRooms.get(roomId);
    let r,state;
    if(entry){r=entry.r;state=entry.state;}
    else{
      const docs=await pollSnapshot(roomId,now);
      if(!docs[0].exists)fail('not-found','الغرفة غير موجودة');
      r=docs[0].data();
      const secret=docs[1]?.data();
      state=secret?.state?JSON.parse(secret.state):null;
      if(r.protocolVersion!==VERSION||r.expiresAt.toMillis()<=now)fail('not-found','الغرفة غير موجودة');
    }
    const sender=r.players.find(p=>p.uid===uid);
    if(!sender||!r.memberUids.includes(uid))fail('permission-denied','الملصقات لأعضاء الغرفة فقط');
    if(r.status==='finished'&&now>=(r.rematchUntil||0))fail('failed-precondition','انتهت الغرفة');
    const times=(stickerGate.get(uid)||[]).filter(at=>now-at<20000);
    if(times.length&&now-times.at(-1)<1500)fail('resource-exhausted','انتظر لحظة بين الملصقات');
    if(times.length>=4)fail('resource-exhausted','ملصقات كثيرة؛ انتظر قليلًا');
    times.push(now);
    if(stickerGate.size>=10000)stickerGate.delete(stickerGate.keys().next().value);
    stickerGate.set(uid,times);
    notePresence(roomId,uid,now);
    const list=roomStickers.get(roomId)||[];
    list.push({id:randomBytes(9).toString('hex'),uid,seat:sender.index,sticker:d.sticker,at:now});
    roomStickers.delete(roomId);roomStickers.set(roomId,list.slice(-8));
    while(roomStickers.size>512)roomStickers.delete(roomStickers.keys().next().value);
    // A sticker is a human action: it wakes an idle seat like chat does.
    if(entry&&wakeSeat(state,r,uid,now))entry.dirtySecret=true;
    // Bots answer rarely and warmly, at most once a minute per room, and
    // only mid-match; the reply rides the next poll a second later.
    const botSeats=(r.botSeats||[]).filter(seat=>!r.players.some(p=>p.index===seat));
    if(r.status==='playing'&&botSeats.length&&now-(botStickerAt.get(roomId)||0)>=60000&&Math.random()<0.18){
      botStickerAt.set(roomId,now);
      const replies={ya_salam:'bravo',kasartaha:'ya_satir',warta:'istanna',bravo:'sahhit',
        laaba_hilwa:'ya_salam',haya_bina:'tamam',biltawfiq:'sahhit',asif:'tamam'};
      const seat=botSeats[Math.floor(Math.random()*botSeats.length)];
      list.push({id:randomBytes(9).toString('hex'),uid:`bot:${seat}`,seat,
        sticker:replies[d.sticker]||'tamam',at:now+900});
      roomStickers.set(roomId,list.slice(-8));
    }
    return reply(r,state,uid,now);
  }
  // Batch 35: a quick reaction at another seat. Membership, whitelist,
  // target seat and the shared sticker flood gate are the whole contract;
  // the effect itself is memory-only like a sticker.
  async function executeReact(uid,d){
    keys(d,['roomId','fx','target']);
    if(!id(d.roomId))fail('invalid-argument','رمز غرفة غير صالح');
    if(!REACTIONS.has(d.fx))fail('invalid-argument','تفاعل غير معروف');
    if(!Number.isInteger(d.target)||d.target<0||d.target>3)fail('invalid-argument','مقعد غير صالح');
    const now=clock(),roomId=d.roomId;
    const entry=liveRooms.get(roomId);
    let r,state;
    if(entry){r=entry.r;state=entry.state;}
    else{
      const docs=await pollSnapshot(roomId,now);
      if(!docs[0].exists)fail('not-found','الغرفة غير موجودة');
      r=docs[0].data();
      const secret=docs[1]?.data();
      state=secret?.state?JSON.parse(secret.state):null;
      if(r.protocolVersion!==VERSION||r.expiresAt.toMillis()<=now)fail('not-found','الغرفة غير موجودة');
    }
    const sender=r.players.find(p=>p.uid===uid);
    if(!sender||!r.memberUids.includes(uid))fail('permission-denied','التفاعل لأعضاء الغرفة فقط');
    if(d.target===sender.index)fail('invalid-argument','اختر لاعبًا آخر');
    const botSeats=(r.botSeats||[]).filter(seat=>!r.players.some(p=>p.index===seat));
    if(!r.players.some(p=>p.index===d.target)&&!botSeats.includes(d.target))
      fail('invalid-argument','المقعد فارغ');
    if(r.status==='finished'&&now>=(r.rematchUntil||0))fail('failed-precondition','انتهت الغرفة');
    const times=(stickerGate.get(uid)||[]).filter(at=>now-at<20000);
    if(times.length&&now-times.at(-1)<1500)fail('resource-exhausted','انتظر لحظة بين التفاعلات');
    if(times.length>=4)fail('resource-exhausted','تفاعلات كثيرة؛ انتظر قليلًا');
    times.push(now);
    if(stickerGate.size>=10000)stickerGate.delete(stickerGate.keys().next().value);
    stickerGate.set(uid,times);
    notePresence(roomId,uid,now);
    const list=roomReactions.get(roomId)||[];
    list.push({id:randomBytes(9).toString('hex'),uid,seat:sender.index,target:d.target,fx:d.fx,at:now});
    roomReactions.delete(roomId);roomReactions.set(roomId,list.slice(-8));
    while(roomReactions.size>512)roomReactions.delete(roomReactions.keys().next().value);
    if(entry&&wakeSeat(state,r,uid,now))entry.dirtySecret=true;
    // A targeted bot answers playfully sometimes, at most once a minute per
    // room, and only mid-match; the reply rides the next poll.
    if(r.status==='playing'&&botSeats.includes(d.target)&&now-(botReactionAt.get(roomId)||0)>=60000&&Math.random()<0.35){
      botReactionAt.set(roomId,now);
      const replies={hit:'laugh',blast:'ice',aim:'clap',ice:'blast',laugh:'clap',clap:'laugh'};
      list.push({id:randomBytes(9).toString('hex'),uid:`bot:${d.target}`,seat:d.target,
        target:sender.index,fx:replies[d.fx]||'laugh',at:now+900});
      roomReactions.set(roomId,list.slice(-8));
    }
    return reply(r,state,uid,now);
  }
  async function executeMain(uid,input){
    if(!id(uid))fail('unauthenticated','سجل دخولك أولًا');keys(input,['op','payload','requestId','protocolVersion']);if(input.protocolVersion!==VERSION)fail('upgrade-required',UPGRADE_MESSAGE);
    const op=str(input.op,1,32),d=input.payload??{},mutation=!readOps.has(op);if(mutation&&(!id(input.requestId)||input.requestId.length<16))fail('invalid-argument','معرّف عملية مطلوب');
    if(mutation)stats.mutations++;
    // Limit attempts, including failed passwords, separately from the operation transaction.
    const now=clock(),sensitive=['joinRoom','createRoom','quickMatch','invite','requestFriend','deleteAccount','report'].includes(op),window=Math.floor(now/60000);
    // One Render instance: throttle in memory instead of billing a Firestore write per poll.
    if(rateLimits.size>=10000)for(const [key,value] of rateLimits)if(value.window!==window)rateLimits.delete(key);
    if(!rateLimits.has(uid)&&rateLimits.size>=10000)fail('resource-exhausted','الخادم مشغول؛ حاول لاحقًا');
    const prior=rateLimits.get(uid),rate=prior?.window===window?prior:{window,count:0,sensitive:0};
    if(rate.count>=180||(sensitive&&rate.sensitive>=12))fail('resource-exhausted','طلبات كثيرة؛ انتظر دقيقة');
    rate.count++;if(sensitive)rate.sensitive++;rateLimits.set(uid,rate);
    lastActivityAt=now;noteActivity(uid,now);
    // Batch 11 admission: new tables are the first thing sacrificed when
    // the free budget or memory runs low; live matches, polls, moves and
    // economy settlement are never blocked by this gate. Rejection here
    // costs no Firestore read or write.
    if(op==='createRoom'||op==='quickMatch'){
      if(!quota.newRoomsAllowed())
        fail('quota-exhausted','إنشاء غرف جديدة متوقف مؤقتًا لحماية الحصة المجانية؛ المباريات الجارية تكمل، حاول لاحقًا');
      if(process.memoryUsage().rss>430*1048576)
        fail('resource-exhausted','الخادم تحت ضغط؛ حاول بعد قليل');
      if(creationWindow.minute!==window)creationWindow={minute:window,count:0};
      if(++creationWindow.count>120)fail('resource-exhausted','غرف جديدة كثيرة الآن؛ حاول بعد دقيقة');
    }
    if(op==='presence'&&d.online===true){keys(d,['online']);return {status:'ok'};}
    if(op==='sticker'&&id(d.roomId))return runLocked(d.roomId,()=>executeSticker(uid,d));
    if(op==='sticker')return executeSticker(uid,d); // validates and fails
    if(op==='react'&&id(d.roomId))return runLocked(d.roomId,()=>executeReact(uid,d));
    if(op==='react')return executeReact(uid,d); // validates and fails
    if(op==='presence'&&d.online===false)lastActivityByUid.delete(uid);
    if(op==='spectate'&&id(d.roomId))return runLocked(d.roomId,()=>executeSpectate(uid,d));
    if(op==='spectate')return executeSpectate(uid,d); // validates and fails
    if(op==='spectateRooms')return executeSpectateRooms(uid,d);
    if(op==='spectateLeave'){
      keys(d,['roomId']);if(!id(d.roomId))fail('invalid-argument','رمز غرفة غير صالح');
      const room=spectatorRooms.get(d.roomId);
      if(room){room.delete(uid);if(!room.size)spectatorRooms.delete(d.roomId);}
      return {status:'left'};
    }
    // Batch 10 routing: playing-room operations run on the in-memory entry
    // under a per-room lock; every other room operation first checkpoints
    // and evicts the entry, then runs the normal Firestore transaction, so
    // membership/economy/admin semantics are unchanged.
    const cacheable=['poll','move','readyRound','nextRound','chat'].includes(op);
    const roomOp=cacheable||['fillBots','start','leave','rematchVote','kick'].includes(op);
    let lockRoomId=roomOp&&id(d.roomId)?d.roomId:null;
    if(!lockRoomId&&op==='joinRoom'&&validRoomCode(normalizeRoomCode(d.code)))
      lockRoomId=`v${VERSION}_${normalizeRoomCode(d.code)}`;
    if(!lockRoomId&&op==='joinRoom'&&!normalizeRoomCode(d.code)&&id(d.roomId))
      lockRoomId=d.roomId;
    if(lockRoomId)return runLocked(lockRoomId,async()=>{
      // Polls load through the shared 5s snapshot, so a waiting/finished
      // room costs exactly the reads it cost before batch 10 and a playing
      // room becomes live from the same snapshot with no extra reads.
      if(op==='poll'&&!liveRooms.has(lockRoomId)){
        keys(d,['roomId','latencyMs']);
        if(d.latencyMs!==undefined&&(!Number.isInteger(d.latencyMs)||d.latencyMs<0||d.latencyMs>60000))
          fail('invalid-argument','قياس اتصال غير صالح');
        const docs=await pollSnapshot(lockRoomId,clock());
        const entry=await loadLive(lockRoomId,clock(),docs);
        if(entry)return executeLive(uid,input,op,d,entry);
        return executeNormal(uid,input,op,d,now,mutation);
      }
      const entry=cacheable?await loadLive(lockRoomId,clock()):liveRooms.get(lockRoomId);
      if(entry&&cacheable)return executeLive(uid,input,op,d,entry);
      if(entry)await evictLive(entry,clock());
      return executeNormal(uid,input,op,d,now,mutation);
    });
    // Operations that read or write the caller's room document outside the
    // lock flush that room first, so they never see a stale checkpoint or
    // overwrite live state. Equip only mirrors the cosmetic into memory.
    if(['quickMatch','createRoom','deleteAccount','answerInvite'].includes(op)){
      for(const entry of [...liveRooms.values()])
        if(entry.r.memberUids.includes(uid))
          await runLocked(entry.id,async()=>{
            const current=liveRooms.get(entry.id);
            if(current)await evictLive(current,clock());
          });
    }
    const result=await executeNormal(uid,input,op,d,now,mutation);
    if(op==='equipItem'){
      const slot=CATALOG.find(item=>item.id===d.itemId)?.kind??d.slot??'frame';
      for(const entry of liveRooms.values())
        for(const p of entry.r.players)if(p.uid===uid){p[slot]=d.itemId;
          if(slot==='table'&&entry.r.hostId===uid&&entry.r.status==='waiting')entry.r.tableSkin=tableSkinOf(d.itemId);
          entry.dirtyRoom=true;}
    }
    return result;
  }
  async function execute(uid,input){
    const uidKey=typeof uid==='string'?uid:'';
    const inFlight=userInFlight.get(uidKey)||0;
    if(inFlight>=24)fail('resource-exhausted','طلبات متزامنة كثيرة؛ انتظر قليلًا');
    userInFlight.set(uidKey,inFlight+1);
    try{return await executeMain(uid,input);}
    catch(error){quota.noteError(error);throw error;}
    finally{
      const left=(userInFlight.get(uidKey)||1)-1;
      if(left>0)userInFlight.set(uidKey,left);else userInFlight.delete(uidKey);
    }
  }
  async function executeLive(uid,input,op,d,entry){
    entry.busy++;
    try{
      const now=clock();
      if(op==='poll'){
        keys(d,['roomId','latencyMs']);
        if(d.latencyMs!==undefined&&(!Number.isInteger(d.latencyMs)||d.latencyMs<0||d.latencyMs>60000))
          fail('invalid-argument','قياس اتصال غير صالح');
      }
      // Chat keeps its idempotency receipt (one write per message, chats
      // are rare); move/ready keep the account-deletion check. Polls read
      // nothing from Firestore at all while the room is live.
      let receipt=null,fingerprint=null;
      // Deletion state is cached 60s per player: a move used to cost one
      // Firestore read for this check alone. Self/admin deletion in this
      // process also invalidates the auth token, so the cache cannot keep
      // a deleted account playing beyond its token's own revocation.
      const deletionKnown=deletionCache.get(uid);
      const checkDeletion=async()=>{
        if(deletionKnown&&clock()<deletionKnown.until){
          if(deletionKnown.deleting)fail('permission-denied','الحساب قيد الحذف');
          return;
        }
        try{
          const deletion=await ref(`accountDeletions/${uid}`).get();
          if(deletionCache.size>=1024)deletionCache.delete(deletionCache.keys().next().value);
          deletionCache.set(uid,{deleting:deletion.exists,until:clock()+60000});
          if(deletion.exists)fail('permission-denied','الحساب قيد الحذف');
        }catch(error){
          if(error?.code==='permission-denied')throw error;
          // Firestore outage/quota: a live match keeps playing from
          // memory instead of freezing every table at once.
          quota.noteError(error);
        }
      };
      if(op==='chat'){
        receipt=ref(`operations/${hash(`${uid}:${input.requestId}`)}`);
        fingerprint=hash(JSON.stringify({op,d}));
        try{
          const [previous]=await Promise.all([receipt.get(),checkDeletion()]);
          if(previous.exists){
            if(previous.data().fingerprint!==fingerprint)fail('invalid-argument','معرّف عملية مستخدم');
            return JSON.parse(previous.data().result);
          }
        }catch(error){
          if(error?.code==='permission-denied'||error?.code==='invalid-argument')throw error;
          // No receipt during an outage: chat rides the room checkpoint
          // instead; a retry after a lost response may duplicate one
          // message, which beats silencing the table.
          quota.noteError(error);receipt=null;
        }
      }else if(op!=='poll')await checkDeletion();
      const snapshot={r:clone(entry.r),secret:clone(entry.secret),state:clone(entry.state),
        dirtyRoom:entry.dirtyRoom,dirtySecret:entry.dirtySecret,lastCheckpointAt:entry.lastCheckpointAt};
      const preRound=entry.state.round,prePhase=entry.state.phase;
      let result;
      try{
        result=await operate(liveTx(entry),uid,op,d,clock(),undefined,undefined,undefined,entry);
      }catch(e){
        // Roll the in-memory entry back exactly like a transaction abort.
        Object.assign(entry,snapshot);
        if(e?.liveFallback){
          // Economy settlement or another document is involved: checkpoint
          // the pre-operation state, evict, and replay on Firestore.
          await evictLive(entry,clock());
          try{return await executeNormal(uid,input,op,d,now,op!=='poll');}
          catch(error){
            quota.noteError(error);
            // Quota/outage during settlement: keep the finished match in
            // memory so the next poll retries settlement instead of
            // losing everything since the last checkpoint. The failed
            // transaction was atomic, so nothing was paid twice.
            if(!liveRooms.has(entry.id))liveRooms.set(entry.id,entry);
            throw error;
          }
        }
        throw e;
      }
      entry.lastAccess=clock();
      const boundary=entry.state.round!==preRound||
        (entry.state.phase==='round_end'&&prePhase!=='round_end');
      if((entry.dirtyRoom||entry.dirtySecret)&&
          (boundary||clock()-entry.lastCheckpointAt>=quota.checkpointMs()))
        await checkpoint(entry,clock());
      if(receipt)try{await receipt.set({uid,fingerprint,result:JSON.stringify(result),
        expiresAt:stamp(now+24*HOUR)});}catch(error){quota.noteError(error);}
      pollCache.delete(entry.id);
      return result;
    }finally{entry.busy--;}
  }
  async function executeNormal(uid,input,op,d,now,mutation){
    if(op==='deleteAccount'){
      // Self-service deletion reuses the admin deletion engine: queueing is
      // idempotent, marks the profile deleting at once, and maintenance
      // detaches rooms/friends/requests/results, then deletes Auth. The
      // exact confirm literal cannot pass by accident or a stray tap.
      keys(d,['confirm']);
      if(d.confirm!=='DELETE')fail('invalid-argument','أكّد حذف الحساب أولًا');
      if(options.adminUids?.has(uid))fail('permission-denied','لا يمكن حذف حساب إداري من اللعبة');
      const job=await queueDeletion(db,uid,uid);
      // Drop any cached token claims at once; the deleting profile already
      // blocks operations, and maintenance deletes the Auth user next.
      options.invalidateTokens?.(uid);
      return {status:'deleting',state:job.state};
    }
    if(op==='leaderboard'){
      keys(d,[]);
      if(leaderboardCache&&now<leaderboardCache.until)return {items:leaderboardCache.items,updatedAt:leaderboardCache.updatedAt};
      // Correct ranking (batch 44): rated players (>=5 human rated games)
      // first by Elo, then unrated by qualification progress. Two
      // single-field queries (automatic indexes, no composite index for
      // Moatez to create) merged and sorted here; the shared 60s cache
      // keeps the extra reads bounded on Spark.
      const [byRating,byProgress]=await Promise.all([
        db.collection('users').orderBy('economy.rating','desc').limit(40).get(),
        db.collection('users').orderBy('economy.ratedGames','desc').limit(40).get()]);
      const merged=new Map();
      for(const doc of [...byRating.docs,...byProgress.docs])
        if(!merged.has(doc.id))merged.set(doc.id,{uid:doc.id,p:doc.data()||{}});
      const num=(p,k,d=0)=>{const v=Number(p.economy?.[k]);return Number.isFinite(v)?v:d;};
      const items=[...merged.values()]
        .filter(({p})=>!p.deleting&&p.economy&&completeProfile(p))
        .sort((a,b)=>{
          const ra=num(a.p,'ratedGames')>=5,rb=num(b.p,'ratedGames')>=5;
          if(ra!==rb)return ra?-1:1;
          if(ra){ // Elo, then wins, then rated games, then XP, then uid
            return num(b.p,'rating',1000)-num(a.p,'rating',1000)
              ||num(b.p,'wins')-num(a.p,'wins')
              ||num(b.p,'ratedGames')-num(a.p,'ratedGames')
              ||num(b.p,'points')-num(a.p,'points')
              ||a.uid.localeCompare(b.uid);}
          // Unrated: qualification progress, then XP, then uid.
          return num(b.p,'ratedGames')-num(a.p,'ratedGames')
            ||num(b.p,'points')-num(a.p,'points')
            ||a.uid.localeCompare(b.uid);})
        .slice(0,20)
        .map(({uid,p})=>{const progress=progressView(p.economy,now);
          return {uid,name:p.name,avatar:p.avatar,country:p.country||'',...cosmetics(p),
          points:Math.max(0,Number(p.economy.points)||0),wins:progress.wins,games:progress.games,
          rating:progress.rating,ratingTier:progress.ratingTier,rank:progress.rank,ratedGames:progress.ratedGames,
          achievements:{unlocked:progress.achievements.unlocked,total:progress.achievements.total}};});
      leaderboardCache={until:now+60000,items,updatedAt:now};
      return {items,updatedAt:now};
    }
    if(op==='poll'){
      keys(d,['roomId','latencyMs']);
      if(!id(d.roomId))fail('invalid-argument','رمز غرفة غير صالح');
      if(d.latencyMs!==undefined&&(!Number.isInteger(d.latencyMs)||d.latencyMs<0||d.latencyMs>60000))fail('invalid-argument','قياس اتصال غير صالح');
      const docs=await pollSnapshot(d.roomId,now);
      const result=await operate(null,uid,op,d,clock(),docs);
      if(result!==null)return result;
    }
    // scrypt runs async and outside the transaction where possible, so it
    // neither blocks the event loop nor repeats on transaction retries.
    const prepared={};
    if(op==='createRoom'&&typeof d.password==='string'&&d.password.trim().length>=4&&d.password.length<=64){
      prepared.salt=randomBytes(16).toString('hex');
      prepared.passwordHash=await passwordHash(d.password.trim(),prepared.salt);
    }
    // Batch 18 guessing gate, outside the transaction so a Firestore retry
    // can never double-count and no Firestore write is spent on counting.
    // Only code attempts count: a roomId join to a public room and an
    // accepted invite are not guesses.
    const joinCode=op==='joinRoom'?normalizeRoomCode(d.code):'';
    if(joinCode){
      const entry=codeGuesses.get(uid);
      if(entry&&clock()<entry.blockedUntil)
        fail('resource-exhausted','محاولات كثيرة؛ انتظر خمس دقائق');
      if(!validRoomCode(joinCode)){noteCodeFailure(uid,clock());fail('invalid-argument',CODE_FAIL);}
    }
    let events=[],result;
    try{result=await db.runTransaction(async tx=>{
      events=[];
      const receipt=mutation&&!receiptlessOps.has(op)?ref(`operations/${hash(`${uid}:${input.requestId}`)}`):null;
      const fingerprint=hash(JSON.stringify({op,d}));
      if(receipt){
        const [previous,deletion]=await tx.getAll(receipt,ref(`accountDeletions/${uid}`));
        if(deletion.exists)fail('permission-denied','الحساب قيد الحذف');
        if(previous.exists){if(previous.data().fingerprint!==fingerprint)fail('invalid-argument','معرّف عملية مستخدم');return JSON.parse(previous.data().result);}
      }else if(mutation){
        const deletion=await tx.get(ref(`accountDeletions/${uid}`));
        if(deletion.exists)fail('permission-denied','الحساب قيد الحذف');
      }
      const result=await operate(tx,uid,op,d,clock(),undefined,(recipient,event,opts)=>events.push([recipient,event,opts]),prepared);
      if(receipt)tx.create(receipt,{uid,fingerprint,result:JSON.stringify(result),expiresAt:stamp(now+24*HOUR)});
      return result;
    });}catch(error){
      if(joinCode&&error?.message===CODE_FAIL)noteCodeFailure(uid,clock());
      throw error;
    }
    if(joinCode)codeGuesses.delete(uid);
    if(mutation||op==='poll')pollCache.delete(result?.room?._id??d.roomId);
    if(op==='equipItem')pollCache.clear();
    for(const [recipient,event] of events)notifications?.publish(recipient,event);
    // Push after the transaction commits, never failing the operation:
    // block checks already ran inside it, so a blocked sender creates no
    // invite/request and therefore no push. Chat mute is client-local and
    // does not govern invites; the recipient's own push toggle does.
    for(const [recipient,event,opts] of events)
      if(opts?.push)await push.notify(recipient,event.kind).catch(()=>{});
    return result;
  }
  execute.invalidateRoom=roomId=>{
    pollCache.delete(roomId);roomPresence.delete(roomId);
    liveRooms.delete(roomId);loadMiss.delete(roomId);spectatorRooms.delete(roomId);roomStickers.delete(roomId);botStickerAt.delete(roomId);roomReactions.delete(roomId);botReactionAt.delete(roomId);
  };
  execute.activityAt=()=>lastActivityAt;
  execute.stats=stats;
  // Diagnostics stay in process memory: they describe cost, never user data.
  execute.diagnostics=()=>({pollCache:pollCache.size,rateLimits:rateLimits.size,
    roomPresence:roomPresence.size,liveRooms:liveRooms.size,
    roomQueues:roomQueues.size,userInFlight:userInFlight.size,spectatorRooms:spectatorRooms.size,
    lastCheckpointAt:stats.lastCheckpointAt||0,quota:quota.snapshot(),stats:{...stats}});
  execute.quota=quota;
  // Deploy/restart path: checkpoint every live room before exit so a
  // Render redeploy mid-match loses nothing, then persist the budget.
  execute.flushLive=async()=>{
    const now=clock();
    await Promise.allSettled([...liveRooms.values()].map(entry=>checkpoint(entry,now)));
    await quota.persist(true);
  };
  return execute;
}
async function removeExpired(db,ref,cutoff){
  return db.runTransaction(async tx=>{
    const current=await tx.get(ref),expiry=current.data()?.expiresAt;
    if(!expiry||expiry.toMillis()>cutoff.toMillis())return false;
    if(ref.parent.id==='rooms')await removeRoom(tx,db,ref.id,current.data().memberUids||[]);
    else tx.delete(ref);
    return true;
  });
}
module.exports={createService,VERSION,UPGRADE_MESSAGE,AUTOPILOT_SECONDS,ONLINE_MS,MAX_SPECTATORS,SPECTATOR_POLL_MS,presenceView,spectatorView,advance,reply,removeExpired,publicRoom,PACE,paceOf,progressView,STICKERS};
