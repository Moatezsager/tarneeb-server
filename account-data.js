'use strict';

const MAX_CONTACTS = 250;

// Economy normalization (batch 9): every read and save passes through here,
// so legacy documents gain the progression fields with safe defaults and
// corrupt values are clamped instead of propagating into rewards or views.
// Unknown fields are dropped; the economy shape is fixed by this module.
const intIn=(value,fallback,min,max)=>typeof value==='number'&&Number.isFinite(value)
  ?Math.min(max,Math.max(min,Math.trunc(value))):fallback;
const dayString=value=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return '';
  const [y,m,d]=value.split('-').map(Number),date=new Date(Date.UTC(y,m-1,d));
  return date.getUTCFullYear()===y&&date.getUTCMonth()===m-1&&date.getUTCDate()===d?value:'';
};
// Batch 19 match history: the last 20 settled matches, newest first, inside
// the same economy document, so settlement keeps its one write per
// participant and no new collection or read appears. Private to the owner:
// only ownProfile (and the self profile edit reply) serializes it.
const HISTORY_MAX=20;
const cleanName=value=>typeof value==='string'&&value.trim()
  ?Array.from(value.trim()).slice(0,64).join(''):'لاعب';
function normalizeHistoryPlayer(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const uid=typeof raw.uid==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(raw.uid)?raw.uid:'';
  // A bot never carries a uid, and a human without a valid uid is not one.
  const human=raw.human===true&&uid!=='';
  const cleanCosmetic=value=>typeof value==='string'&&/^[a-z0-9_]{1,64}$/.test(value)?value:'';
  return {uid:human?uid:'',name:cleanName(raw.name),human,
    avatar:/^avatar_([1-9]|1[0-2])$/.test(raw.avatar||'')?raw.avatar:'avatar_1',
    frame:cleanCosmetic(raw.frame),effect:cleanCosmetic(raw.effect),
    score:intIn(raw.score,0,-100000,100000)};
}
function normalizeHistory(raw){
  if(!Array.isArray(raw))return [];
  return raw.filter(entry=>entry&&typeof entry==='object'&&!Array.isArray(entry))
    .map(entry=>{
      const players=(Array.isArray(entry.players)?entry.players:[])
        .slice(0,3).map(normalizeHistoryPlayer).filter(Boolean);
      const score=intIn(entry.score,0,-100000,100000);
      return {
        at:intIn(entry.at,0,0,4102444800000),
        won:entry.won===true,
        left:entry.left===true,
        score,
        // Stored rank wins; a corrupt one is rebuilt from the seat scores.
        rank:intIn(entry.rank,Math.min(4,1+players.filter(p=>p.score>score).length),1,4),
        target:intIn(entry.target,0,0,100000),
        pace:entry.pace==='fast'?'fast':'normal',
        gold:intIn(entry.gold,0,0,1000000),
        ratingDelta:intIn(entry.ratingDelta,0,-1000,1000),
        players,
      };
    })
    .sort((a,b)=>b.at-a.at)
    .slice(0,HISTORY_MAX);
}
// Owner-only view: a fresh normalized copy, never shared with stored state.
const historyView=account=>normalizeHistory((account?.value??account)?.history);
function normalizeEconomy(raw){
  const e=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
  const winStreak=intIn(e.winStreak,0,0,100000);
  const dailyDay=dayString(e.dailyDay),lastRatedDay=dayString(e.lastRatedDay);
  const lastRatedKey=typeof e.lastRatedKey==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(e.lastRatedKey)?e.lastRatedKey:'';
  return {
    gold:intIn(e.gold,0,0,1e12),
    owned:Array.isArray(e.owned)?[...new Set(e.owned.filter(x=>typeof x==='string'&&x.length<=64))].slice(0,64):[],
    points:intIn(e.points,0,0,1e12),
    wins:intIn(e.wins,0,0,1000000),
    games:intIn(e.games,0,0,1000000),
    rating:intIn(e.rating,1000,600,1800),
    ratedGames:intIn(e.ratedGames,0,0,1000000),
    winStreak,
    bestWinStreak:Math.max(winStreak,intIn(e.bestWinStreak,0,0,100000)),
    bestScore:intIn(e.bestScore,0,0,100000),
    dailyDay,
    dailyStreak:dailyDay?intIn(e.dailyStreak,0,0,10000):0,
    lastRatedKey,
    lastRatedDay,
    lastRatedCount:lastRatedKey&&lastRatedDay?intIn(e.lastRatedCount,0,0,10000):0,
    // Batch 12 missions/achievements, compact counters in the same economy
    // document: no new collections and no extra writes (settlement reuses
    // the one economy write it already made).
    missionDay:dayString(e.missionDay),
    missionPlay:dayString(e.missionDay)?intIn(e.missionPlay,0,0,1000):0,
    missionRounds:dayString(e.missionDay)?intIn(e.missionRounds,0,0,1000):0,
    missionHuman:dayString(e.missionDay)?intIn(e.missionHuman,0,0,1000):0,
    missionPaidMask:dayString(e.missionDay)?intIn(e.missionPaidMask,0,0,127):0,
    roundsWon:intIn(e.roundsWon,0,0,1000000),
    flawlessWins:intIn(e.flawlessWins,0,0,100000),
    humanGames:intIn(e.humanGames,0,0,1000000),
    friendGames:intIn(e.friendGames,0,0,1000000),
    bestDailyStreak:Math.max(dayString(e.dailyDay)?intIn(e.dailyStreak,0,0,10000):0,
      intIn(e.bestDailyStreak,0,0,10000)),
    achMask:intIn(e.achMask,0,0,4095),
    history:normalizeHistory(e.history),
  };
}

// Libya calendar day (Africa/Tripoli) as YYYY-MM-DD; daily rewards and the
// anti-farm rated window both reset on this boundary, not UTC.
const libyaFormat=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Tripoli',year:'numeric',month:'2-digit',day:'2-digit'});
function libyaDay(now=Date.now()){
  const parts=Object.fromEntries(libyaFormat.formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
const previousDay=day=>new Date(Date.parse(`${day}T00:00:00Z`)-86400000).toISOString().slice(0,10);
// Next Libya midnight as epoch ms, for the gift/missions countdowns.
// Africa/Tripoli has been fixed at UTC+02 since 2013 (no DST), so the
// boundary is the Libya day start plus 24h; libyaDay above stays the
// authority for which day it is.
const libyaResetAt=(now=Date.now())=>Date.parse(`${libyaDay(now)}T00:00:00Z`)-2*3600000+86400000;
// Reward for a claim that lands on the given streak day: 10,12,...,22.
const dailyReward=streak=>10+Math.min(Math.max(streak,1)-1,6)*2;

// Batch 40 ranks: short Libyan/Arabic table names beside Elo. Thresholds
// only; no stored field, no economy change. Unrated stays explicit until
// five rated human matches, exactly as before.
const RANKS=[
  {id:'unrated',name:'غير مصنّف بعد',at:0,suit:3},
  {id:'table_kid',name:'ولد الطاولة',at:600,suit:3},
  {id:'majlis_guest',name:'ضيف المجلس',at:900,suit:2},
  {id:'majlis_player',name:'لاعب مجلس',at:1000,suit:2},
  {id:'trick_hunter',name:'صيّاد لمّات',at:1100,suit:1},
  {id:'table_sheikh',name:'شيخ الطاولة',at:1200,suit:1},
  {id:'koubi_sultan',name:'سلطان الكوبي',at:1300,suit:0},
  {id:'tarneeb_legend',name:'أسطورة طرنيب',at:1400,suit:0},
];
function rankView(economy){
  const e=normalizeEconomy(economy);
  if(e.ratedGames<5)return {...RANKS[0],tier:0,rating:e.rating,ratedGames:e.ratedGames,
    nextName:RANKS[1].name,nextAt:5,remaining:5-e.ratedGames,progress:e.ratedGames/5};
  let tier=1;
  RANKS.forEach((rank,i)=>{if(i>0&&e.rating>=rank.at)tier=i;});
  const current=RANKS[tier],next=RANKS[tier+1]||null;
  const span=next?next.at-current.at:1;
  return {...current,tier,rating:e.rating,ratedGames:e.ratedGames,
    nextName:next?next.name:'',nextAt:next?next.at:0,
    remaining:next?Math.max(0,next.at-e.rating):0,
    progress:next?Math.min(1,Math.max(0,(e.rating-current.at)/span)):1};
}
function ratingTier(economy){return rankView(economy).name;}

// Batch 12: three daily missions (Libya day, auto-paid once at match
// settlement, seated players only so join-and-leave farms nothing) and
// permanent achievements derived from counters already in the economy
// document, so veterans are backfilled from their existing stats.
// Batch 30: every mission gained a level 2 (same counter, higher target,
// smaller reward) plus a small all-complete bonus. Level 1 is untouched,
// so today's progress and already-paid bits keep their exact meaning;
// level 2 pays bits 3-5 and the bonus bit 6 of the same paid mask, in
// the same single economy write. Economy: level 1 max 18 gold/day as
// before; level 2 adds at most 3+4+5 and the bonus 4, and only on a day
// with 2+ finished matches, 4 round wins and 2 human matches, so the
// heavy-day ceiling is 34 while a normal day stays near the old 18.
const MISSIONS=[
  {id:'play',field:'missionPlay',title:'طاولة اليوم',desc:'العب مباراة كاملة حتى النهاية',target:1,reward:4,target2:2,reward2:3},
  {id:'rounds',field:'missionRounds',title:'جولتين في الجيب',desc:'كن صاحب أعلى نتيجة في جولتين',target:2,reward:6,target2:4,reward2:4},
  {id:'human',field:'missionHuman',title:'رفقة الطاولة',desc:'العب مباراة مع لاعب بشري آخر',target:1,reward:8,target2:2,reward2:5},
];
const MISSION_BONUS=4;
// Batch 40: 11 families, 41 tier badges, all derived from counters that
// already live in the economy document. No new field, read, write, gold or
// reward; veterans backfill instantly and only a tier crossed during the
// settled match is announced.
const ACHIEVEMENT_FAMILIES=[
  {id:'games',title:'طاولات',desc:'أكمل مباريات',suit:3,metric:e=>e.games,tiers:[
    ['first_table',1,'أول طاولة'],['games10',10,'10 طاولات'],['fifty_games',50,'50 طاولة'],['games100',100,'100 طاولة'],['games250',250,'250 طاولة']]},
  {id:'wins',title:'انتصارات',desc:'اربح مباريات',suit:0,metric:e=>e.wins,tiers:[
    ['first_win',1,'أول فوز'],['ten_wins',10,'10 انتصارات'],['wins25',25,'25 فوزاً'],['wins50',50,'50 فوزاً'],['wins100',100,'100 فوز']]},
  {id:'streak',title:'سلسلة فوز',desc:'اربح متتالية',suit:0,metric:e=>e.bestWinStreak,tiers:[
    ['streak3',3,'سلسلة 3'],['streak5',5,'سلسلة 5'],['streak8',8,'سلسلة 8'],['streak12',12,'سلسلة 12']]},
  {id:'rounds',title:'جولات',desc:'كن الأعلى',suit:1,metric:e=>e.roundsWon,tiers:[
    ['rounds10',10,'10 جولات'],['round_hunter',50,'صيّاد الجولات'],['rounds150',150,'150 جولة'],['rounds400',400,'400 جولة']]},
  {id:'flawless',title:'فوز نظيف',desc:'الأعلى كل جولة',suit:0,metric:e=>e.flawlessWins,tiers:[
    ['flawless',1,'فوز نظيف'],['flawless3',3,'نظيف ×3'],['flawless10',10,'نظيف ×10']]},
  {id:'human',title:'رفقة بشر',desc:'العب مع بشر',suit:2,metric:e=>e.humanGames,tiers:[
    ['human1',1,'أول رفقة'],['human10',10,'رفيق الطاولات'],['human25',25,'25 رفقة'],['human50',50,'50 رفقة']]},
  {id:'friend',title:'مع الرفقة',desc:'العب مع صديق',suit:2,metric:e=>e.friendGames,tiers:[
    ['friend1',1,'مباراة صديق'],['friend10',10,'10 مع صديق'],['friend25',25,'25 مع صديق']]},
  {id:'score',title:'نتيجة كبرى',desc:'حقق نتيجة عالية',suit:0,metric:e=>e.bestScore,tiers:[
    ['sharp61',61,'حسم 61'],['score75',75,'نتيجة 75'],['score90',90,'نتيجة 90']]},
  {id:'rating',title:'تصنيف',desc:'مباريات بشرية',suit:0,metric:e=>e.ratedGames>=5?e.rating:0,tiers:[
    ['rating1050',1050,'تصنيف 1050'],['gold_tier',1150,'تصنيف 1150'],['rating1250',1250,'تصنيف 1250'],['rating1350',1350,'تصنيف 1350']]},
  {id:'daily',title:'حضور',desc:'هدية أيام متتالية',suit:2,metric:e=>e.bestDailyStreak,tiers:[
    ['daily3',3,'حضور 3 أيام'],['daily7',7,'حضور 7 أيام'],['daily14',14,'حضور 14 يوماً'],['daily30',30,'حضور 30 يوماً']]},
  {id:'points',title:'خبرة',desc:'اجمع نقاط خبرة',suit:3,metric:e=>e.points,tiers:[
    ['points500',500,'خبرة 500'],['points2000',2000,'خبرة 2000'],['points5000',5000,'خبرة 5000']]},
];
const ACHIEVEMENTS=ACHIEVEMENT_FAMILIES.flatMap(family=>family.tiers.map(([id,target,title],i)=>({
  id,title,desc:family.desc,family:family.id,familyTitle:family.title,suit:family.suit,
  tier:i+1,tiers:family.tiers.length,target,metric:family.metric})));
// The stored 12-bit mask keeps its batch-12 meaning for old documents and
// clients; batch-40 tiers themselves are derived and never stored.
const LEGACY_ACHIEVEMENT_IDS=['first_table','first_win','ten_wins','fifty_games','streak5','flawless','round_hunter','human10','friend1','sharp61','gold_tier','daily7'];
function achievementDone(economy,achievement){
  const e=normalizeEconomy(economy);
  if(achievement.metric(e)>=achievement.target)return true;
  const legacy=LEGACY_ACHIEVEMENT_IDS.indexOf(achievement.id);
  return legacy>=0&&Boolean(e.achMask&(1<<legacy));
}
function achievementMask(economy){
  const e=normalizeEconomy(economy);let mask=e.achMask;
  LEGACY_ACHIEVEMENT_IDS.forEach((id,i)=>{
    const achievement=ACHIEVEMENTS.find(a=>a.id===id);
    if(achievement&&achievement.metric(e)>=achievement.target)mask|=1<<i;
  });
  return mask;
}
function achievementsView(economy){
  const e=normalizeEconomy(economy);
  const items=ACHIEVEMENTS.map(a=>({id:a.id,title:a.title,desc:a.desc,family:a.family,
    familyTitle:a.familyTitle,suit:a.suit,tier:a.tier,tiers:a.tiers,
    progress:Math.min(a.metric(e),a.target),target:a.target,done:achievementDone(e,a)}));
  const families=ACHIEVEMENT_FAMILIES.map(family=>{
    const value=family.metric(e);
    const tiers=family.tiers.map(([id,target,title],i)=>({id,target,title,tier:i+1,
      done:achievementDone(e,ACHIEVEMENTS.find(a=>a.id===id))}));
    const done=tiers.filter(t=>t.done).length;
    const next=tiers.find(t=>!t.done)||null;
    const previous=done?tiers[done-1].target:0;
    return {id:family.id,title:family.title,desc:family.desc,suit:family.suit,value,
      unlocked:done,total:tiers.length,tiers,
      next:next?{...next,progress:Math.min(value,next.target),remaining:Math.max(0,next.target-value),
        ratio:next.target>previous?Math.min(1,Math.max(0,(value-previous)/(next.target-previous))):1}:null};
  });
  const next=families.filter(f=>f.next).sort((a,b)=>
    b.next.ratio-a.next.ratio||a.next.remaining-b.next.remaining)[0];
  return {unlocked:items.filter(x=>x.done).length,total:items.length,items,families,
    next:next?{family:next.id,familyTitle:next.title,suit:next.suit,...next.next}:null};
}
function missionsView(economy,now=Date.now()){
  const e=normalizeEconomy(economy),day=libyaDay(now),fresh=e.missionDay===day;
  return MISSIONS.map((m,i)=>{
    const count=fresh?e[m.field]:0;
    const progress=Math.min(count,m.target);
    // Level-1 fields keep their batch-12 meaning for older clients; the
    // level-2 fields ride alongside for the batch-30 sheet.
    return {id:m.id,title:m.title,desc:m.desc,progress,target:m.target,reward:m.reward,
      done:progress>=m.target,paid:fresh&&Boolean(e.missionPaidMask&(1<<i)),
      count:Math.min(count,m.target2),target2:m.target2,reward2:m.reward2,
      done2:count>=m.target2,paid2:fresh&&Boolean(e.missionPaidMask&(1<<(i+3))),
      level:count>=m.target2?3:count>=m.target?2:1};
  });
}
// Applies one settled match to missions/achievements. Caller captures a
// pre-match economy snapshot before updating stats, so backfilled veterans
// are not re-announced and only tiers crossed in this match are.
// ctx: {seated,won,roundsWon,flawless,human,friend,day}. Leavers earn no
// mission or counter credit. Returns what the victory screen announces.
function applyMatchProgress(e,ctx,before){
  const completed=[];let missionGold=0;
  if(ctx.seated){
    if(e.missionDay!==ctx.day){
      e.missionDay=ctx.day;e.missionPlay=0;e.missionRounds=0;e.missionHuman=0;e.missionPaidMask=0;
    }
    e.missionPlay+=1;
    e.missionRounds+=Math.max(0,Math.trunc(ctx.roundsWon)||0);
    if(ctx.human)e.missionHuman+=1;
    MISSIONS.forEach((m,i)=>{
      if(e[m.field]>=m.target&&!(e.missionPaidMask&(1<<i))){
        e.missionPaidMask|=1<<i;e.gold+=m.reward;missionGold+=m.reward;
        completed.push({id:m.id,title:m.title,reward:m.reward,level:1});
      }
      if(e[m.field]>=m.target2&&!(e.missionPaidMask&(1<<(i+3)))){
        e.missionPaidMask|=1<<(i+3);e.gold+=m.reward2;missionGold+=m.reward2;
        completed.push({id:m.id,title:m.title,reward:m.reward2,level:2});
      }
    });
    if((e.missionPaidMask&7)===7&&!(e.missionPaidMask&64)){
      e.missionPaidMask|=64;e.gold+=MISSION_BONUS;missionGold+=MISSION_BONUS;
      completed.push({id:'all',title:'إكمال الكل',reward:MISSION_BONUS,level:1});
    }
    e.roundsWon+=Math.max(0,Math.trunc(ctx.roundsWon)||0);
    if(ctx.won&&ctx.flawless)e.flawlessWins+=1;
    if(ctx.human)e.humanGames+=1;
    if(ctx.friend)e.friendGames+=1;
  }
  e.achMask=achievementMask(e);
  const beforeEconomy=before&&typeof before==='object'?before:null;
  const unlocked=ACHIEVEMENTS.filter(a=>achievementDone(e,a)&&
    !(beforeEconomy?achievementDone(beforeEconomy,a):
      LEGACY_ACHIEVEMENT_IDS.includes(a.id)&&Boolean((before||0)&(1<<LEGACY_ACHIEVEMENT_IDS.indexOf(a.id)))))
    .map(a=>({id:a.id,title:a.title,family:a.family,tier:a.tier,suit:a.suit}));
  return {missionGold,completed,unlocked};
}

// Public progression view. Accepts a raw economy object or an account
// wrapper ({value}) and normalizes either way. daily.reward is always the
// amount of the next claim (today's if available, tomorrow's if already
// claimed), and daily.streak is the streak that claim would extend or, when
// already claimed, the current streak.
function progressView(account,now=Date.now()){
  const e=normalizeEconomy(account?.value??account);
  const achievements=achievementsView(e),rank=rankView(e);
  const day=libyaDay(now),claimed=e.dailyDay>=day&&e.dailyDay!=='';
  const nextStreak=claimed||e.dailyDay===previousDay(day)?e.dailyStreak+1:1;
  return {
    games:e.games,wins:e.wins,
    winRate:e.games?Math.round(Math.min(1,e.wins/e.games)*10000)/10000:0,
    rating:e.rating,ratingTier:rank.name,rank,ratedGames:e.ratedGames,
    winStreak:e.winStreak,bestWinStreak:e.bestWinStreak,bestScore:e.bestScore,
    daily:{available:!claimed,streak:claimed?e.dailyStreak:nextStreak,reward:dailyReward(nextStreak),day,
      resetsAt:libyaResetAt(now)},
    missions:missionsView(e,now),
    missionsBonus:{reward:MISSION_BONUS,
      done:e.missionDay===day&&(e.missionPaidMask&7)===7,
      paid:e.missionDay===day&&Boolean(e.missionPaidMask&64)},
    resetsAt:libyaResetAt(now),
    achievements,
    next:{achievement:achievements.next,rank},
  };
}

async function economy(tx, db, uid, user) {
  if (user.economy) return {value:normalizeEconomy(user.economy), legacy:[]};
  const [wallet, stats] = await tx.getAll(db.doc(`wallets/${uid}`), db.doc(`rankedStats/${uid}`));
  return {
    value:normalizeEconomy({
      gold:wallet.data()?.gold, owned:wallet.data()?.owned,
      points:stats.data()?.points, wins:stats.data()?.wins, games:stats.data()?.games,
    }),
    legacy:[wallet,stats].filter(doc=>doc.exists),
  };
}

function saveEconomy(tx, ref, account) {
  account.value=normalizeEconomy(account.value);
  tx.set(ref,{economy:account.value},{merge:true});
  for (const doc of account.legacy) tx.delete(doc.ref);
}

async function contacts(tx, db, uid, user) {
  if (Array.isArray(user.contacts)) return {items:user.contacts, legacy:[]};
  const legacy = (await tx.get(db.collection(`users/${uid}/friends`).limit(MAX_CONTACTS+1))).docs;
  // shortcut: oversized legacy lists stay in their subcollection to avoid truncation.
  if (legacy.length > MAX_CONTACTS) return null;
  const items = legacy.map(doc => {
    const {name,avatar,searchId,country,createdAt}=doc.data();
    return {uid:doc.id,name:name||'لاعب',avatar:avatar||'avatar_1',searchId:searchId||'',country:country||'',createdAt:createdAt?.toMillis()||0};
  });
  return {items, legacy};
}

function saveContacts(tx, db, uid, state) {
  tx.update(db.doc(`users/${uid}`),{contacts:state.items});
  for (const doc of state.legacy) tx.delete(doc.ref);
}

async function hasFriend(tx, db, uid, user, other) {
  if (Array.isArray(user.contacts)) return user.contacts.some(friend=>friend.uid===other);
  return (await tx.get(db.doc(`users/${uid}/friends/${other}`))).exists;
}

module.exports = {economy, saveEconomy, contacts, saveContacts, hasFriend, MAX_CONTACTS,
  normalizeEconomy, progressView, historyView, HISTORY_MAX, ratingTier, libyaDay, previousDay, libyaResetAt, dailyReward,
  MISSIONS, MISSION_BONUS, ACHIEVEMENTS, ACHIEVEMENT_FAMILIES, RANKS, rankView, achievementMask, missionsView, achievementsView, applyMatchProgress};
