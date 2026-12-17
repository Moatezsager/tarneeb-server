const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const e=require('../engine');
const fixture=path.resolve(__dirname,'fixtures/rules-parity.json');
test('server engine matches recorded Godot decisions and individual rule transitions',()=>{
  const cases=JSON.parse(fs.readFileSync(fixture,'utf8'));assert(cases.length>300);
  for(const {before,operation:o,after} of cases){
    if(o.kind==='act')assert.deepEqual(e.ai(before,o.player),{action:o.action,value:o.value});
    assert(o.kind==='collect'?e.collect(before):e.act(before,o.player,o.action,o.value));
    assert.deepEqual(before,after,`${before.mode} round ${before.round} revision ${before.revision}`);
  }
});

test('parity fixture covers trap, instant finish, extension and match winner',()=>{
  const cases=JSON.parse(fs.readFileSync(fixture,'utf8'));
  assert(cases.some(c=>c.after.trap?.[0]>=0),'hearts trap case present');
  assert(cases.some(c=>c.after.winner>=0&&c.before.bids[c.after.winner]>=11),'instant 11-13 finish present');
  assert(cases.some(c=>c.after.target>c.before.target),'target extension present');
  assert(cases.some(c=>c.after.winner>=0&&c.before.bids[c.after.winner]<11),'normal match winner present');
  assert(cases.some(c=>c.before.difficulty===1&&c.operation.kind==='act'),'difficulty-1 decision present');
  assert(!JSON.stringify(cases).includes('leaderPressure'),'dead policy weight stays removed');
});
