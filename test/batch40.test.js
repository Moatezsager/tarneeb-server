'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {normalizeEconomy,progressView,applyMatchProgress,ACHIEVEMENTS,ACHIEVEMENT_FAMILIES,RANKS}=require('../account-data');
const NOON=Date.UTC(2026,11,26,10,0,0);

test('batch40: 42 tier badges in 11 families derive from existing counters',()=>{
  assert.equal(ACHIEVEMENTS.length,42);
  assert.equal(ACHIEVEMENT_FAMILIES.length,11);
  const view=progressView({games:24,wins:13,rating:1058,ratedGames:9,bestWinStreak:5,
    bestScore:64,roundsWon:31,humanGames:6,bestDailyStreak:3,points:340},NOON);
  assert.equal(view.achievements.total,42);
  assert.equal(view.achievements.unlocked,11);
  assert.equal(view.achievements.families.length,11);
  assert.deepEqual(view.achievements.families.find(f=>f.id==='human').next,
    {id:'human10',target:10,title:'رفيق الطاولات',tier:2,done:false,progress:6,remaining:4,ratio:5/9});
  assert.equal(view.next.achievement.id,'points500');
  assert.equal(view.next.achievement.remaining,160);
});

test('batch40: Libyan ranks beside Elo with next-rank progress',()=>{
  assert.equal(RANKS.length,8);
  const unrated=progressView({rating:1400,ratedGames:3},NOON);
  assert.deepEqual([unrated.rank.name,unrated.rank.remaining,unrated.rank.nextName],
    ['غير مصنّف بعد',2,'ولد الطاولة']);
  const view=progressView({rating:1058,ratedGames:9},NOON);
  assert.deepEqual([view.ratingTier,view.rank.name,view.rank.nextName,view.rank.remaining],
    ['لاعب مجلس','لاعب مجلس','صيّاد لمّات',42]);
  assert.equal(view.rank.progress,0.58);
  const top=progressView({rating:1500,ratedGames:20},NOON);
  assert.deepEqual([top.rank.name,top.rank.nextName,top.rank.remaining,top.rank.progress],
    ['أسطورة طرنيب','',0,1]);
});

test('batch40: only tiers crossed in the match announce; no gold or new stored field',()=>{
  const before=normalizeEconomy({gold:50,games:9,wins:9,points:490,roundsWon:9,humanGames:9});
  const e={...before,games:10,wins:10,points:500};
  const out=applyMatchProgress(e,{seated:true,won:true,roundsWon:1,flawless:false,
    human:true,friend:false,day:'2026-12-26'},before);
  assert.deepEqual(out.unlocked.map(a=>a.id),['games10','ten_wins','rounds10','human10','points500']);
  assert.equal(out.missionGold,12,'missions unchanged: play 4 + human 8');
  assert.equal(e.gold,62,'achievements themselves pay no gold');
  assert.deepEqual(Object.keys(normalizeEconomy(e)).sort(),Object.keys(before).sort());
});
