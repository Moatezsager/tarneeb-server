'use strict';
const {Timestamp}=require('firebase-admin/firestore');
const {createHash}=require('node:crypto');
const {AppError}=require('./errors');
const {VERSION,presenceView}=require('./service');
const {removeRoom}=require('./room-lifecycle');
const {queueDeletion}=require('./account-deletion');
const {economy,saveEconomy}=require('./account-data');
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
function createAdmin(db,auth,adminUids,maintenance,invalidateRoom,invalidateTokens){
  async function describeUsers(users,now=Date.now()){
    const refs=users.flatMap(u=>['users','accountDeletions'].map(name=>db.doc(`${name}/${u.uid}`)));
    const docs=refs.length?await db.getAll(...refs):[];
    const legacy=users.filter((_,i)=>!docs[i*2].data()?.economy);
    const wallets=legacy.length?await db.getAll(...legacy.map(u=>db.doc(`wallets/${u.uid}`))):[];
    const legacyGold=new Map(wallets.map(doc=>[doc.id,doc.data()?.gold||0]));
    return users.map((u,index)=>{
      const [profile,deletion]=docs.slice(index*2,index*2+2),p=profile.data()||{},seen=presenceView(p,now);
      return {uid:u.uid,email:u.email||'',name:p.name||u.displayName||'',searchId:p.searchId||'',country:p.country||'',
        disabled:u.disabled,online:seen.online,lastSeen:seen.lastSeenAt,lastSignIn:u.metadata?.lastSignInTime||'',
        gold:p.economy?.gold??legacyGold.get(u.uid)??0,hasProfile:profile.exists,deleting:deletion.exists,
        protected:adminUids.has(u.uid),createdAt:u.metadata?.creationTime||''};
    });
  }
  async function resolveUid(query){
    if(query.includes('@')){
      try{return (await auth.getUserByEmail(query)).uid;}catch{return '';}
    }
    if(validId(query)){
      try{return (await auth.getUser(query)).uid;}catch{}
    }
    if(/^[A-Za-z0-9-]{3,32}$/.test(query)){
      const found=await db.collection('users').where('searchId','==',query.toUpperCase()).limit(1).get();
      if(found.size)return found.docs[0].id;
    }
    return '';
  }
  return async function admin(actor,action,data={}){
    if(!adminUids.has(actor))throw new AppError('permission-denied','غير مصرح لك بالإدارة');
    if(action==='users'){
      if(typeof data.cursor!=='string'||data.cursor.length>2000)throw new AppError('invalid-argument','صفحة غير صالحة');
      const page=await auth.listUsers(25,data.cursor||undefined);
      return {items:await describeUsers(page.users),cursor:page.pageToken||''};
    }
    if(action==='findUser'){
      if(typeof data.query!=='string'||data.query.length>254||Object.keys(data).some(k=>k!=='query'))throw new AppError('invalid-argument','أدخل معرّفًا أو بريدًا للبحث');
      const query=data.query.trim();
      if(!query)throw new AppError('invalid-argument','أدخل معرّفًا أو بريدًا للبحث');
      const uid=await resolveUid(query);
      if(!uid)return {item:null};
      const user=await auth.getUser(uid),[item]=await describeUsers([user]);
      const pointer=(await db.doc(`activeRooms/${uid}`).get()).data();
      let room=null;
      if(pointer?.roomId){
        const doc=await db.doc(`rooms/${pointer.roomId}`).get();
        if(doc.exists)room={id:doc.id,code:doc.data().code,status:doc.data().status};
      }
      return {item:{...item,room}};
    }
    if(action==='rooms'){
      const docs=await db.collection('rooms').where('protocolVersion','in',[2,VERSION]).orderBy('updatedAt','desc').limit(30).get();
      return {items:docs.docs.map(doc=>{const r=doc.data();return {id:doc.id,code:r.code,status:r.status,hostName:r.hostName,mode:r.mode,locked:r.locked,
        players:r.players.map(p=>({name:p.name,index:p.index,status:p.status,latencyMs:p.latencyMs||0})),botSeats:r.botSeats||[],
        createdAt:r.createdAt?.toMillis()||0,updatedAt:r.updatedAt.toMillis(),expiresAt:r.expiresAt?.toMillis()||0};})};
    }
    if(action==='reports'){
      if(Object.keys(data).some(k=>k!=='cursor'))throw new AppError('invalid-argument','طلب غير صالح');
      const docs=await db.collection('reports').orderBy('createdAt','desc').limit(30).get();
      return {items:docs.docs.map(doc=>{const r=doc.data();return {id:doc.id,fromUid:r.fromUid,fromName:r.fromName||'',
        toUid:r.toUid,toName:r.toName||'',reason:r.reason,note:r.note||'',status:r.status||'open',
        createdAt:r.createdAt?.toMillis()||0,resolvedAt:r.resolvedAt?.toMillis()||0};})};
    }
    if(action==='resolveReport'){
      const {reportId,status}=data;
      if(!validId(reportId)||!['closed','actioned'].includes(status)||
          Object.keys(data).some(k=>!['reportId','status'].includes(k)))
        throw new AppError('invalid-argument','بلاغ أو حسم غير صالح');
      const reportRef=db.doc(`reports/${reportId}`),auditRef=db.collection('adminAudit').doc();
      return db.runTransaction(async tx=>{
        const doc=await tx.get(reportRef);
        if(!doc.exists)throw new AppError('not-found','البلاغ غير موجود');
        const now=Timestamp.now();
        // Resolved reports are kept 90 days for reference, then the
        // maintenance expiry sweep removes them; open ones live 180 days.
        tx.update(reportRef,{status,resolvedBy:actor,resolvedAt:now,
          expiresAt:Timestamp.fromMillis(now.toMillis()+90*86400000)});
        tx.create(auditRef,{actor,action,target:reportId,state:'completed',createdAt:now});
        return {status};
      });
    }
    if(action==='audit'){
      const docs=await db.collection('adminAudit').orderBy('createdAt','desc').limit(30).get();
      return {items:docs.docs.map(doc=>{const {finishedAt,...entry}=doc.data();return {...entry,createdAt:entry.createdAt.toMillis(),finishedAt:finishedAt?.toMillis()||null};})};
    }
    if(action==='cleanup'){
      if(Object.keys(data).length)throw new AppError('invalid-argument','طلب غير صالح');
      if(!maintenance)throw new AppError('unavailable','خدمة التنظيف غير متاحة');
      if(!maintenance.snapshot().running)maintenance.request(true);
      return maintenance.snapshot();
    }
    if(action==='deleteUser'){
      if(!validId(data.uid)||data.confirm!==data.uid||Object.keys(data).some(k=>!['uid','confirm'].includes(k)))throw new AppError('invalid-argument','اكتب معرّف الحساب لتأكيد الحذف');
      if(adminUids.has(data.uid))throw new AppError('permission-denied','لا يمكن حذف حساب إداري هنا');
      const job=await queueDeletion(db,data.uid,actor);
      invalidateTokens?.(data.uid);
      if(job.state==='pending')maintenance?.request();
      return job;
    }
    if(action==='creditGold'){
      const {uid,amount,requestId}=data;
      if(!validId(uid)||!Number.isSafeInteger(amount)||amount<1||amount>1000000||!validId(requestId)||requestId.length<16||
          Object.keys(data).some(k=>!['uid','amount','requestId'].includes(k)))throw new AppError('invalid-argument','أدخل كمية صحيحة من 1 إلى مليون ذهب');
      const key=createHash('sha256').update(`${actor}:${requestId}`).digest('hex');
      const audit=db.doc(`adminAudit/${key}`);
      return db.runTransaction(async tx=>{
        const [prior,profile,deletion]=await tx.getAll(audit,db.doc(`users/${uid}`),db.doc(`accountDeletions/${uid}`));
        if(prior.exists){
          const entry=prior.data();
          if(entry.action!==action||entry.target!==uid||entry.amount!==amount)throw new AppError('invalid-argument','معرّف إجراء مستخدم');
          return {gold:entry.after};
        }
        if(deletion.exists)throw new AppError('failed-precondition','الحساب قيد الحذف');
        if(!profile.exists)throw new AppError('not-found','ملف اللاعب غير موجود');
        const account=await economy(tx,db,uid,profile.data());
        const before=account.value.gold,after=before+amount;
        if(!Number.isSafeInteger(before)||before<0||!Number.isSafeInteger(after))throw new AppError('failed-precondition','رصيد الحساب يحتاج مراجعة');
        const now=Timestamp.now();
        account.value.gold=after;
        saveEconomy(tx,profile.ref,account);
        tx.create(audit,{actor,action,target:uid,amount,before,after,state:'completed',createdAt:now});
        return {gold:after};
      });
    }
    if(action==='userStatus'){
      if(!validId(data.uid)||typeof data.disabled!=='boolean'||Object.keys(data).some(k=>!['uid','disabled'].includes(k)))throw new AppError('invalid-argument','طلب غير صالح');
      if(adminUids.has(data.uid))throw new AppError('permission-denied','لا يمكن تغيير حالة حساب إداري هنا');
      if((await db.doc(`accountDeletions/${data.uid}`).get()).exists)throw new AppError('failed-precondition','الحساب قيد الحذف');
      // Write the intent before changing Auth; a failed final log remains visibly pending.
      const record=await db.collection('adminAudit').add({actor,action,target:data.uid,disabled:data.disabled,state:'pending',createdAt:Timestamp.now()});
      await auth.updateUser(data.uid,{disabled:data.disabled});
      if(data.disabled){await auth.revokeRefreshTokens(data.uid);invalidateTokens?.(data.uid);}
      await record.update({state:'completed'});
      return {updated:true};
    }
    if(action==='revokeSessions'){
      if(!validId(data.uid)||Object.keys(data).some(k=>k!=='uid'))throw new AppError('invalid-argument','طلب غير صالح');
      if(adminUids.has(data.uid))throw new AppError('permission-denied','لا يمكن إنهاء جلسات حساب إداري');
      if((await db.doc(`accountDeletions/${data.uid}`).get()).exists)throw new AppError('failed-precondition','الحساب قيد الحذف');
      // Record intent before touching Auth so a failed final log stays visible.
      const record=await db.collection('adminAudit').add({actor,action,target:data.uid,state:'pending',createdAt:Timestamp.now()});
      await auth.revokeRefreshTokens(data.uid);
      invalidateTokens?.(data.uid);
      await record.update({state:'completed'});
      return {updated:true};
    }
    if(action==='closeRoom'){
      if(!validId(data.roomId)||Object.keys(data).some(k=>k!=='roomId'))throw new AppError('invalid-argument','غرفة غير صالحة');
      const roomRef=db.doc(`rooms/${data.roomId}`),auditRef=db.collection('adminAudit').doc();
      await db.runTransaction(async tx=>{
        const doc=await tx.get(roomRef);if(!doc.exists||![2,VERSION].includes(doc.data().protocolVersion))throw new AppError('not-found','الغرفة غير موجودة');
        await removeRoom(tx,db,data.roomId,doc.data().memberUids);
        tx.create(auditRef,{actor,action,target:data.roomId,state:'completed',createdAt:Timestamp.now()});
      });
      invalidateRoom?.(data.roomId);
      return {closed:true};
    }
    throw new AppError('not-found','عملية غير موجودة');
  };
}
module.exports={createAdmin};
