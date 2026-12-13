'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {react}=require('../bot-reactions');
const room=()=>({players:[{index:0,uid:'human'}],botSeats:[1,2,3],chat:[]});
const state=()=>({round:2,tricks:3,last_trick:[10,12,13,14],lead:1,phase:'playing',scores:[20,5,3,1],names:['H','B','C','D'],bids:[2,2,2,2],taken:[0,1,0,0]});
test('bot reacts to public queen capture once with bounded room and target cooldowns',()=>{
  const r=room(),s=state();
  s.hands=new Proxy([],{get(){throw Error('Reactions must not inspect private cards');}});
  react(r,s,1000);assert.equal(r.chat.length,1);assert.equal(r.chat[0].text,'🥊 0');assert.equal(r.chat[0].seat,1);assert.equal(r.chat[0].round,2);assert.equal(r.chat[0].phase,'playing');
  react(r,s,1000);assert.equal(r.chat.length,1);
  react(r,{...s,tricks:4},47000);assert.equal(r.chat.length,1,'same target protected for 90 seconds');
  react(r,{...s,tricks:5},92000);assert.equal(r.chat.length,2);
  react(r,{...s,tricks:6},200000);assert.equal(r.chat.length,2,'two reactions per round maximum');
  react(r,{...s,round:3},201000);assert.equal(r.chat.length,3);
});
test('ordinary tricks stay quiet and disconnected humans are never impersonated',()=>{
  const r=room(),s=state();react(r,{...s,last_trick:[0,1,2,3]},1000);assert.equal(r.chat.length,0);
  r.players.push({index:1,uid:'away',status:'disconnected'});react(r,s,2000);assert.equal(r.chat.length,0);
  react(r,{...s,round:1},3000);assert.equal(r.chat.length,0);
});
test('react while the table is visible, before the final trick and results',()=>{
  const s={...state(),tricks:10,king:0,last_trick:[0,1,2,3],bids:[4,2,2,2],taken:[0,2,4,4]};
  const r=room();react(r,s,1000);assert.equal(r.chat[0].text,'💥 0');
  const fresh=room();react(fresh,{...s,king:1,scores:[1,20,3,5]},1000);assert.equal(fresh.chat[0].text,'👏');
  for(const end of [{tricks:12},{phase:'round_end'},{phase:'finished'}]){
    const quiet=room();react(quiet,{...s,...end},1000);assert.deepEqual(quiet.chat,[]);
  }
});

test('old bot reactions expire from replies while human chat remains',()=>{
  const {reply}=require('../service'),r=room();
  r.createdAt=r.updatedAt=r.expiresAt={toMillis:()=>0};
  r.chat=[{bot:true,at:1000,text:'👏'},{at:1000,text:'hello',uid:'human'}];
  assert.equal(reply(r,null,'human',11000).room.chat.length,2);
  assert.equal(reply(r,null,'human',11001).room.chat.length,1);
});

test('two occupied bot seats exchange contextual chat within the round budget',()=>{
  const r=room(),s={...state(),last_trick:[1,2,3,4],tricks:2};
  react(r,s,1000);assert.equal(r.chat[0].seat,2);assert.match(r.chat[0].text,/B/);
  react(r,{...s,tricks:6,lead:2},47000);assert.equal(r.chat[1].seat,1);assert.match(r.chat[1].text,/ردّيتها/);
});

test('call out a ruff only when a side suit was actually led',()=>{
  const s={...state(),tricks:2,last_trick:[22,4,35,44]};
  const cut=room(),heartLead=room();
  react(cut,s,1000,22);react(heartLead,s,1000,4);
  assert.match(cut.chat[0].text,/قصّة/);assert.doesNotMatch(heartLead.chat[0].text,/قصّة/);
});

test('a human gets named praise after cutting, without duplicate replies',()=>{
  const r=room(),s={...state(),lead:0,tricks:4,last_trick:[4,22,35,44]};
  react(r,s,1000,22);react(r,s,1100,22);
  assert.equal(r.chat.length,1);assert.equal(r.chat[0].text,'قصّة حلوة يا H!');
  assert.ok(r.botSeats.includes(r.chat[0].seat));
});
