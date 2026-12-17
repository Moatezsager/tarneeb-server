'use strict';

// Batch 11 (free-plan pressure): one in-process estimate of Firestore and
// Auth usage, shared by service/admin/maintenance/http. Firestore Spark
// quotas reset at midnight Pacific; the counter follows that day boundary
// and also accumulates a calendar month for the owner's monthly view.
// Counts are estimates, not billing: transaction retries count their reads,
// a recursive delete counts once, and usage before this process started is
// only known from the throttled persisted snapshot (systemUsage/current,
// flushed at most every five minutes, so persistence itself costs ~1 write
// per flush and 1 read per start). Console numbers remain the truth.
const DAY_FORMAT=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',
  year:'numeric',month:'2-digit',day:'2-digit'});
const DEFAULT_LIMITS={reads:50000,writes:20000,deletes:20000};
const PERSIST_MS=5*60000;

function pacificDay(now){return DAY_FORMAT.format(new Date(now));}
function positive(value,fallback){const n=Number(value);return Number.isFinite(n)&&n>0?n:fallback;}

function createQuota({clock=Date.now,limits={},persistMs=PERSIST_MS}={}){
  const caps={reads:positive(limits.reads,DEFAULT_LIMITS.reads),
    writes:positive(limits.writes,DEFAULT_LIMITS.writes),
    deletes:positive(limits.deletes,DEFAULT_LIMITS.deletes)};
  let day=pacificDay(clock()),month=day.slice(0,7);
  let today={reads:0,writes:0,deletes:0,authVerifies:0};
  let thisMonth={reads:0,writes:0,deletes:0,authVerifies:0};
  let exhaustedDay='',degradedUntil=0,persistedAt=0,dirty=0,db=null,loading=null;
  const startedAt=clock();let lastPersistAt=startedAt;

  function rollover(){
    const now=clock(),currentDay=pacificDay(now);
    if(currentDay===day)return;
    day=currentDay;
    if(day.slice(0,7)!==month){month=day.slice(0,7);thisMonth={reads:0,writes:0,deletes:0,authVerifies:0};}
    today={reads:0,writes:0,deletes:0,authVerifies:0};
    if(exhaustedDay!==day)exhaustedDay='';
    dirty++;
  }
  function add(kind,n=1){
    if(!(n>0))return;
    rollover();today[kind]+=n;thisMonth[kind]+=n;dirty+=n;
    if(db&&clock()-lastPersistAt>=persistMs)void persist();
  }
  function ratio(){
    rollover();
    return Math.max(today.reads/caps.reads,today.writes/caps.writes,today.deletes/caps.deletes);
  }
  function level(){
    const r=ratio();
    if(exhaustedDay===day||r>=1)return 'exhausted';
    if(r>=0.95)return 'critical';
    if(r>=0.85)return 'conserve';
    if(r>=0.7)return 'warn';
    return 'normal';
  }
  function snapshot(){
    const r=ratio(),lvl=level();
    return {estimate:true,day,month,resetTimezone:'America/Los_Angeles',
      today:{...today},thisMonth:{...thisMonth},limits:{...caps},
      percent:Math.round(r*1000)/10,level:lvl,
      checkpointMs:lvl==='critical'||lvl==='exhausted'?300000:lvl==='conserve'?180000:60000,
      newRoomsAllowed:lvl!=='critical'&&lvl!=='exhausted'&&clock()>=degradedUntil,
      degradedUntil:clock()<degradedUntil?degradedUntil:0,
      persistedAt,uptimeSeconds:Math.floor((clock()-startedAt)/1000)};
  }
  async function persist(force=false){
    if(!db||(!dirty&&!force))return false;
    const now=clock();
    if(!force&&now-lastPersistAt<persistMs)return false;
    lastPersistAt=now;
    const savedDirty=dirty;dirty=0;
    try{
      // This write counts itself through the wrapped db (+1 write).
      await db.doc('systemUsage/current').set({day,month,today,thisMonth,updatedAt:now});
      persistedAt=now;return true;
    }catch{dirty+=savedDirty;return false;}
  }
  function attach(wrappedDb){
    db=wrappedDb;
    if(loading)return loading;
    loading=(async()=>{
      try{
        const doc=await db.doc('systemUsage/current').get(); // counts 1 read
        const saved=doc.exists?doc.data():null;
        if(!saved)return;
        rollover();
        if(saved.month===month&&saved.thisMonth)
          for(const kind of Object.keys(thisMonth))
            thisMonth[kind]=Math.max(thisMonth[kind],Number(saved.thisMonth[kind])||0);
        if(saved.day===day&&saved.today)
          for(const kind of Object.keys(today))
            today[kind]=Math.max(today[kind],Number(saved.today[kind])||0);
        persistedAt=Number(saved.updatedAt)||0;
      }catch{/* estimate starts at zero; console remains the truth */}
    })();
    return loading;
  }
  function noteError(error){
    const code=String(error?.code??'');
    if(error?.code===8||code==='RESOURCE_EXHAUSTED'){
      rollover();exhaustedDay=day;dirty++;
    }else if(error?.code===14||code==='UNAVAILABLE'||code==='deadline-exceeded'){
      degradedUntil=Math.max(degradedUntil,clock()+60000);
    }
  }
  return {add,attach,persist,noteError,snapshot,level,ratio,
    checkpointMs:()=>snapshot().checkpointMs,
    newRoomsAllowed:()=>snapshot().newRoomsAllowed,
    // Test/ops seam: seed the estimate (e.g. from console numbers).
    seed(counts){for(const [kind,n] of Object.entries(counts))add(kind,Number(n)||0);}};
}

// Counting wrapper around the Firestore handle. Every module receives the
// wrapped db from server.js, so service, admin and maintenance usage all
// land in the same estimate. Wrapping is idempotent per quota instance.
function wrapDb(db,quota){
  if(!db||db.__quota===quota)return db;
  const wrapRef=ref=>{
    if(!ref||typeof ref!=='object'||ref.__quotaWrapped)return ref;
    const wrapped={id:ref.id,path:ref.path,parent:ref.parent,__quotaWrapped:true,__raw:ref,
      async get(){const snap=await ref.get();quota.add('reads',1);return wrapSnap(snap);},
      async set(data,options){const out=await ref.set(data,options);quota.add('writes',1);return out;},
      async update(data){const out=await ref.update(data);quota.add('writes',1);return out;},
      async create(data){const out=await ref.create(data);quota.add('writes',1);return out;},
      async delete(){const out=await ref.delete();quota.add('deletes',1);return out;},
      collection:name=>wrapQuery(ref.collection(name))};
    return wrapped;
  };
  // Real SDK snapshots keep exists/data on prototypes, so spreading one
  // would lose them; rebuild the surface callers actually use.
  const wrapSnap=snap=>{
    if(!snap||typeof snap!=='object')return snap;
    if(Array.isArray(snap.docs)){
      const docs=snap.docs.map(wrapSnap);
      return {docs,size:snap.size??docs.length,empty:snap.empty??!docs.length,
        forEach:fn=>docs.forEach(fn),docChanges:()=>snap.docChanges?.()||[]};
    }
    return {exists:snap.exists,id:snap.id,ref:wrapRef(snap.ref),
      data:()=>snap.data(),get:field=>snap.get?.(field)};
  };
  const wrapQuery=query=>{
    if(!query||typeof query!=='object')return query;
    const wrapped={__quotaWrapped:true,__raw:query};
    for(const method of ['where','orderBy','limit','startAfter','startAt','endBefore','endAt','select'])
      if(typeof query[method]==='function')wrapped[method]=(...args)=>wrapQuery(query[method](...args));
    if(typeof query.doc==='function')wrapped.doc=id=>wrapRef(id===undefined?query.doc():query.doc(id));
    if(typeof query.add==='function')wrapped.add=async data=>{
      const ref=await query.add(data);quota.add('writes',1);return wrapRef(ref);};
    if(typeof query.get==='function')wrapped.get=async()=>{
      const snap=await query.get();
      quota.add('reads',Math.max(1,snap.docs?.length??snap.size??1));
      return wrapSnap(snap);};
    return wrapped;
  };
  const wrapTx=tx=>({
    async get(target){
      const snap=await tx.get(target?.__raw||(target?.__quotaWrapped?db.doc(target.path):target));
      quota.add('reads',target?.path?1:Math.max(1,snap.docs?.length??snap.size??1));
      return wrapSnap(snap);},
    async getAll(...refs){
      const snaps=await tx.getAll(...refs.map(r=>r?.__quotaWrapped?db.doc(r.path):r));
      quota.add('reads',refs.length);return snaps.map(wrapSnap);},
    set(ref,data,options){quota.add('writes',1);return tx.set(ref?.__quotaWrapped?db.doc(ref.path):ref,data,options);},
    update(ref,data){quota.add('writes',1);return tx.update(ref?.__quotaWrapped?db.doc(ref.path):ref,data);},
    create(ref,data){quota.add('writes',1);return tx.create(ref?.__quotaWrapped?db.doc(ref.path):ref,data);},
    delete(ref){quota.add('deletes',1);return tx.delete(ref?.__quotaWrapped?db.doc(ref.path):ref);}});
  const wrapped={__quota:quota,
    doc:path=>wrapRef(db.doc(path)),
    collection:name=>wrapQuery(db.collection(name)),
    async getAll(...refs){
      const snaps=await db.getAll(...refs.map(r=>r?.__quotaWrapped?db.doc(r.path):r));
      quota.add('reads',refs.length);return snaps.map(wrapSnap);},
    runTransaction:(fn,options)=>db.runTransaction(tx=>fn(wrapTx(tx)),options),
    batch(){
      const batch=db.batch();let writes=0,deletes=0;
      const unwrap=r=>r?.__quotaWrapped?db.doc(r.path):r;
      return {set(r,d,o){writes++;batch.set(unwrap(r),d,o);return this;},
        update(r,d){writes++;batch.update(unwrap(r),d);return this;},
        create(r,d){writes++;batch.create(unwrap(r),d);return this;},
        delete(r){deletes++;batch.delete(unwrap(r));return this;},
        async commit(){const out=await batch.commit();quota.add('writes',writes);quota.add('deletes',deletes);return out;}};
    },
    async recursiveDelete(ref){
      const out=await db.recursiveDelete(ref?.__quotaWrapped?db.doc(ref.path):ref);
      quota.add('deletes',1);return out;},
    terminate:()=>db.terminate?.()};
  return wrapped;
}

module.exports={createQuota,wrapDb,pacificDay,DEFAULT_LIMITS};
