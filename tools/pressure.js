'use strict';
// Local pressure measurement only: in-memory Firestore stand-in, fake game
// clock, no production traffic. HUMANS=4 node tools/pressure.js 25,50,100
// Burst polls land in the same instant, so p95 is a queueing worst case;
// real clients stagger their 1s polls. Compare CPU/op, not wall alone.
const {randomBytes}=require('node:crypto');
const {Timestamp}=require('firebase-admin/firestore');
const {createService}=require('../service');
const rid=()=>randomBytes(16).toString('hex');
function fakeDb(){const store=new Map();let reads=0,writes=0;
 const clone=v=>v instanceof Timestamp?v:Array.isArray(v)?v.map(clone):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,clone(x)])):v;
 const snap=p=>({exists:store.has(p),id:p.split('/').at(-1),ref:doc(p),data:()=>store.has(p)?clone(store.get(p)):undefined});
 function doc(p){return{id:p.split('/').at(-1),path:p,parent:{id:p.split('/').at(-2)},async get(){reads++;return snap(p)},async set(d,o){writes++;store.set(p,o?.merge?{...store.get(p),...clone(d)}:clone(d))},async update(d){writes++;store.set(p,{...store.get(p),...clone(d)})},async delete(){writes++;store.delete(p)}}}
 function query(c,w=[],lim=Infinity){const q={where:(f,o,v)=>query(c,[...w,[f,o,v]],lim),orderBy:()=>q,startAfter:()=>q,limit:n=>query(c,w,n),async get(){const docs=[...store.keys()].filter(p=>p.startsWith(c+'/')&&p.split('/').length===c.split('/').length+1).filter(p=>w.every(([f,o,v])=>o==='=='?store.get(p)[f]===v:true)).slice(0,lim).map(snap);reads+=Math.max(1,docs.length);return{docs,size:docs.length}}};return q}
 const tx={get:t=>t.path?(reads++,Promise.resolve(snap(t.path))):t.get(),getAll:async(...r)=>{reads+=r.length;return r.map(x=>snap(x.path))},set:(r,d,o)=>{writes++;store.set(r.path,o?.merge?{...store.get(r.path),...clone(d)}:clone(d))},create:(r,d)=>{writes++;store.set(r.path,clone(d))},update:(r,d)=>{writes++;store.set(r.path,{...store.get(r.path),...clone(d)})},delete:r=>{writes++;store.delete(r.path)}};
 return{store,doc,collection:n=>query(n),runTransaction:f=>f(tx),reads:()=>reads,writes:()=>writes}}
async function run(rooms){
 const db=fakeDb();let now=1000000;const api=createService(db,()=>now);
 const call=(uid,op,payload={})=>api(uid,{op,payload,requestId:rid(),protocolVersion:3});
 const ids=[];const HUMANS=Number(process.env.HUMANS||1);
 for(let i=0;i<rooms;i++){now+=500;const uid='u'+i+'_0';db.store.set('users/'+uid,{uid,name:'player'+i,age:25,gender:'male',country:'LY',avatar:'avatar_1',searchId:'LY-'+uid,contacts:[],profileComplete:true,status:'online',economy:{gold:0,owned:[],points:0,wins:0,games:0}});
  const c=await call(uid,'createRoom',{mode:'FFA',target:61,difficulty:1,isPublic:true,password:''});for(let g=1;g<HUMANS;g++){const gu='u'+i+'_'+g;db.store.set('users/'+gu,{uid:gu,name:'player'+i+'_'+g,age:25,gender:'male',country:'LY',avatar:'avatar_1',searchId:'LY-'+gu,contacts:[],profileComplete:true,status:'online',economy:{gold:0,owned:[],points:0,wins:0,games:0}});await call(gu,'joinRoom',{code:c.room.code,password:''});ids.push([gu,c.room._id]);}ids.push([uid,c.room._id]);
  await call(uid,'fillBots',{roomId:c.room._id});await call(uid,'start',{roomId:c.room._id});}
 const cpu0=process.cpuUsage(),t0=performance.now(),mem0=process.memoryUsage().rss;let ops=0,lat=[];
 for(let round=0;round<60;round++){now+=1700;
  const rs=await Promise.all(ids.map(async([uid,roomId])=>{const s=performance.now();const r=await call(uid,'poll',{roomId});lat.push(performance.now()-s);ops++;return[uid,roomId,r]}));
  for(const[uid,roomId,r]of rs)if(r.view.phase==='round_end'&&r.view.winner<0){await call(uid,'readyRound',{roomId,round:r.view.round});ops++;}
 }
 const wall=(performance.now()-t0)/1000,cpu=process.cpuUsage(cpu0);lat.sort((a,b)=>a-b);
 console.log(JSON.stringify({rooms,players:ids.length,ops,wall_s:+wall.toFixed(2),ops_s:Math.round(ops/wall),cpu_ms:Math.round((cpu.user+cpu.system)/1000),rss_mb:Math.round(process.memoryUsage().rss/1048576),rss_delta_mb:+((process.memoryUsage().rss-mem0)/1048576).toFixed(1),p50_ms:+lat[Math.floor(lat.length*.5)].toFixed(2),p95_ms:+lat[Math.floor(lat.length*.95)].toFixed(2),max_ms:+lat.at(-1).toFixed(1),reads:db.reads(),writes:db.writes(),live:api.diagnostics().liveRooms}));
}
(async()=>{const rooms=(process.argv[2]||'25,50,100,200').split(',').map(Number);for(const n of rooms)await run(n)})().catch(e=>{console.error(e);process.exit(1)});
