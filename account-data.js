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
  normalizeEconomy, progressView, ratingTier, libyaDay, previousDay, dailyReward};
