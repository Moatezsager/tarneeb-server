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
  return {uid:human?uid:'',name:cleanName(raw.name),human,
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
    missionPaidMask:dayString(e.missionDay)?intIn(e.missionPaidMask,0,0,7):0,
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
// Reward for a claim that lands on the given streak day: 10,12,...,22.
const dailyReward=streak=>10+Math.min(Math.max(streak,1)-1,6)*2;

function ratingTier(economy){
  const e=normalizeEconomy(economy);
  if(e.ratedGames<5)return 'غير مصنّف بعد';
  if(e.rating<950)return 'برونزي';
  if(e.rating<1050)return 'فضي';
  if(e.rating<1150)return 'ذهبي';
  if(e.rating<1250)return 'بلاتيني';
  return 'ماسي';
}


// Batch 12: three daily missions (Libya day, auto-paid once at match
// settlement, seated players only so join-and-leave farms nothing) and
// permanent achievements derived from counters already in the economy
// document, so veterans are backfilled from their existing stats.
const MISSIONS=[
  {id:'play',field:'missionPlay',title:'طاولة اليوم',desc:'العب مباراة كاملة حتى النهاية',target:1,reward:4},
  {id:'rounds',field:'missionRounds',title:'جولتين في الجيب',desc:'كن صاحب أعلى نتيجة في جولتين',target:2,reward:6},
  {id:'human',field:'missionHuman',title:'رفقة الطاولة',desc:'العب مباراة مع لاعب بشري آخر',target:1,reward:8},
];
const ACHIEVEMENTS=[
  {id:'first_table',title:'أول طاولة',desc:'العب أول مباراة كاملة',metric:e=>e.games,target:1},
  {id:'first_win',title:'أول فوز',desc:'اربح أول مباراة',metric:e=>e.wins,target:1},
  {id:'ten_wins',title:'عشرة انتصارات',desc:'اربح 10 مباريات',metric:e=>e.wins,target:10},
  {id:'fifty_games',title:'خمسون طاولة',desc:'العب 50 مباراة كاملة',metric:e=>e.games,target:50},
  {id:'streak5',title:'سلسلة الخمسة',desc:'اربح 5 مباريات متتالية',metric:e=>e.bestWinStreak,target:5},
  {id:'flawless',title:'فوز نظيف',desc:'اربح مباراة وكن الأعلى في كل جولاتها',metric:e=>e.flawlessWins,target:1},
  {id:'round_hunter',title:'صيّاد الجولات',desc:'كن الأعلى في 50 جولة',metric:e=>e.roundsWon,target:50},
  {id:'human10',title:'رفيق الطاولات',desc:'العب 10 مباريات مع بشر',metric:e=>e.humanGames,target:10},
  {id:'friend1',title:'مع الرفقة',desc:'العب مباراة مع صديق',metric:e=>e.friendGames,target:1},
  {id:'sharp61',title:'نتيجة الحسم',desc:'حقق نتيجة 61 أو أكثر',metric:e=>e.bestScore,target:61},
  {id:'gold_tier',title:'الذهبي الحقيقي',desc:'صل بتصنيفك إلى 1150 في مباريات بشرية',metric:e=>e.ratedGames>=5?e.rating:0,target:1150},
  {id:'daily7',title:'حضور أسبوع',desc:'استلم مكافأة اليوم 7 أيام متتالية',metric:e=>e.bestDailyStreak,target:7},
];
function achievementMask(economy){
  const e=normalizeEconomy(economy);let mask=e.achMask;
  ACHIEVEMENTS.forEach((a,i)=>{if(a.metric(e)>=a.target)mask|=1<<i;});
  return mask;
}
function missionsView(economy,now=Date.now()){
  const e=normalizeEconomy(economy),day=libyaDay(now),fresh=e.missionDay===day;
  return MISSIONS.map((m,i)=>{
    const progress=fresh?Math.min(e[m.field],m.target):0;
    return {id:m.id,title:m.title,desc:m.desc,progress,target:m.target,reward:m.reward,
      done:progress>=m.target,paid:fresh&&Boolean(e.missionPaidMask&(1<<i))};
  });
}
function achievementsView(economy){
  const e=normalizeEconomy(economy),mask=achievementMask(e);
  const items=ACHIEVEMENTS.map((a,i)=>({id:a.id,title:a.title,desc:a.desc,
    progress:Math.min(a.metric(e),a.target),target:a.target,done:Boolean(mask&(1<<i))}));
  return {unlocked:items.filter(x=>x.done).length,total:items.length,items};
}
// Applies one settled match to missions/achievements. Caller has already
// updated games/wins/streak/bestScore/rating and captured beforeMask from
// the pre-match economy, so backfilled veterans are not re-announced.
// ctx: {seated,won,roundsWon,flawless,human,friend,day}. Leavers earn no
// mission or counter credit. Returns what the victory screen announces.
function applyMatchProgress(e,ctx,beforeMask){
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
        completed.push({id:m.id,title:m.title,reward:m.reward});
      }
    });
    e.roundsWon+=Math.max(0,Math.trunc(ctx.roundsWon)||0);
    if(ctx.won&&ctx.flawless)e.flawlessWins+=1;
    if(ctx.human)e.humanGames+=1;
    if(ctx.friend)e.friendGames+=1;
  }
  e.achMask=achievementMask(e);
  const unlocked=ACHIEVEMENTS.filter((a,i)=>(e.achMask&(1<<i))&&!(beforeMask&(1<<i)))
    .map(a=>({id:a.id,title:a.title}));
  return {missionGold,completed,unlocked};
}

// Public progression view. Accepts a raw economy object or an account
// wrapper ({value}) and normalizes either way. daily.reward is always the
// amount of the next claim (today's if available, tomorrow's if already
// claimed), and daily.streak is the streak that claim would extend or, when
// already claimed, the current streak.
function progressView(account,now=Date.now()){
  const e=normalizeEconomy(account?.value??account);
  const day=libyaDay(now),claimed=e.dailyDay>=day&&e.dailyDay!=='';
  const nextStreak=claimed||e.dailyDay===previousDay(day)?e.dailyStreak+1:1;
  return {
    games:e.games,wins:e.wins,
    winRate:e.games?Math.round(Math.min(1,e.wins/e.games)*10000)/10000:0,
    rating:e.rating,ratingTier:ratingTier(e),ratedGames:e.ratedGames,
    winStreak:e.winStreak,bestWinStreak:e.bestWinStreak,bestScore:e.bestScore,
    daily:{available:!claimed,streak:claimed?e.dailyStreak:nextStreak,reward:dailyReward(nextStreak),day},
    missions:missionsView(e,now),
    achievements:achievementsView(e),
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
  normalizeEconomy, progressView, historyView, HISTORY_MAX, ratingTier, libyaDay, previousDay, dailyReward,
  MISSIONS, ACHIEVEMENTS, achievementMask, missionsView, achievementsView, applyMatchProgress};
