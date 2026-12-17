'use strict';

const {Timestamp} = require('firebase-admin/firestore');
const {removeExpired, VERSION} = require('./service');
const {removeRoom} = require('./room-lifecycle');
const {processDeletion} = require('./account-deletion');

const INTERVAL_MS = 120000;
const ABANDONED_MS = 180000;
// A playing room survives a collective disconnect of up to 20 minutes;
// waiting rooms keep the 3-minute threshold. The room's own 6-hour expiry
// still bounds everything.
const ABANDONED_PLAYING_MS = 20*60000;
const EXPIRY_INTERVAL_MS = 15*60000;
// No rateLimits collection: rate limiting is in process memory (service.js)
// and nothing writes that collection, so sweeping it only burned reads.
const EXPIRING = ['rooms','roomSecrets','roomResults','operations','friendRequests','roomInvites','accountDeletions','reports','reportLimits'];
// Audit rows are the only collection without expiresAt. Keep 180 days by default;
// set AUDIT_RETENTION_DAYS=0 to retain them forever, or a smaller number to trim more.
const rawAuditDays = Number(process.env.AUDIT_RETENTION_DAYS);
const AUDIT_RETENTION_DAYS = Number.isFinite(rawAuditDays) && rawAuditDays >= 0 ? rawAuditDays : 180;
const AUDIT_RETENTION_MS = AUDIT_RETENTION_DAYS*86400000;

function createMaintenance(db, auth, invalidateRoom, activityAt, invalidateTokens, quota) {
  const state = {running:false, lastRun:0, removed:0, accounts:0, audit:0, errors:0, skippedIdleCycles:0,
    intervalSeconds:INTERVAL_MS/1000, expirySeconds:EXPIRY_INTERVAL_MS/1000, auditRetentionDays:AUDIT_RETENTION_DAYS};
  let nextExpirySweep = 0, nextAuditSweep = 0, rerun = false, forceNext = false;
  let hasRunFull = false, pendingWork = false;
  const snapshot = () => ({...state,nextRunAt:state.lastRun?state.lastRun+INTERVAL_MS:0,nextExpiryAt:nextExpirySweep,nextAuditAt:AUDIT_RETENTION_MS?nextAuditSweep:0});

  function failure(error) {
    state.errors++;quota?.noteError(error);
    console.error(JSON.stringify({event:'cleanup_failed',code:String(error.code||'internal').slice(0,80)}));
  }
  async function sweep(query, remove, counter='removed') {
    try {
      const docs = (await query.limit(80).get()).docs;
      for (let i = 0; i < docs.length; i += 8) {
        const results = await Promise.allSettled(docs.slice(i,i+8).map(remove));
        for (const result of results) {
          if (result.status === 'rejected') failure(result.reason);
          else if (result.value) state[counter]++;
        }
      }
      return docs.length;
    } catch (error) { failure(error); }
  }
  async function run() {
    if (state.running) return snapshot();
    // Idle skip: with no player activity for 25 minutes (beyond the playing
    // stale threshold, so live rooms were already judged) and no pending
    // deletion/expiry backlog, queries would only burn Spark reads. The
    // first cycle after startup and any explicit request() always run full;
    // expiry cleanup of old documents simply waits for the next activity.
    const idleSince = activityAt ? Date.now()-activityAt() : 0;
    if (hasRunFull && !forceNext && !pendingWork && activityAt && idleSince>25*60000) {
      state.skippedIdleCycles++;
      state.lastRun = Date.now();
      return snapshot();
    }
    forceNext = false;
    state.running = true;
    state.removed = state.accounts = state.audit = state.errors = 0;
    const now = Timestamp.now();
    try {
      const jobs = await db.collection('accountDeletions').where('nextAttemptAt','<=',now).limit(4).get();
      pendingWork = jobs.docs.length>0;
      for (const job of jobs.docs) {
        try { if (await processDeletion(db,auth,job.ref,invalidateRoom)){state.accounts++;invalidateTokens?.(job.id);} }
        catch (error) {
          failure(error);
          try {
            await db.runTransaction(async tx => {
              const current=await tx.get(job.ref);
              if(current.data()?.state==='pending')tx.update(job.ref,{nextAttemptAt:Timestamp.fromMillis(Date.now()+INTERVAL_MS)});
            });
          } catch (retryError) { failure(retryError); }
        }
      }
      // Batch 11: expiry/audit/stale sweeps are deferrable; account
      // deletion is not. At conserve+ the sweeps wait for a new quota day
      // instead of competing with live matches for the last writes.
      const quotaLevel=quota?.level()||'normal';
      const deferSweeps=quotaLevel==='conserve'||quotaLevel==='critical'||quotaLevel==='exhausted';
      state.quotaLevel=quotaLevel;state.sweepsDeferred=deferSweeps;
      if(!deferSweeps&&now.toMillis()>=nextExpirySweep){
        let backlog=false;
        for (const name of EXPIRING) {
          const count=await sweep(db.collection(name).where('expiresAt','<=',now),async doc=>{
            const removed=await removeExpired(db,doc.ref,now);
            if(removed&&['rooms','roomSecrets','roomResults'].includes(name))invalidateRoom?.(doc.id);
            return removed;
          });
          backlog=backlog||count===80;
        }
        nextExpirySweep=now.toMillis()+(backlog?INTERVAL_MS:EXPIRY_INTERVAL_MS);
        pendingWork=pendingWork||backlog;
      }
      if(!deferSweeps&&AUDIT_RETENTION_MS && now.toMillis()>=nextAuditSweep){
        const count=await sweep(db.collection('adminAudit').where('createdAt','<=',Timestamp.fromMillis(now.toMillis()-AUDIT_RETENTION_MS)),
          async doc=>{await doc.ref.delete();return true;},'audit');
        nextAuditSweep=now.toMillis()+(count===80?INTERVAL_MS:24*3600000);
      }
      const cutoff = Timestamp.fromMillis(now.toMillis()-ABANDONED_MS);
      const playingCutoff = now.toMillis()-ABANDONED_PLAYING_MS;
      const stale = db.collection('rooms').where('protocolVersion','in',[2,VERSION])
        .where('updatedAt','<=',cutoff).orderBy('updatedAt','desc');
      if(!deferSweeps)await sweep(stale, async doc => {
        const removed=await db.runTransaction(async tx => {
          const room = (await tx.get(doc.ref)).data();
          if (!room || room.updatedAt.toMillis()>cutoff.toMillis()) return false;
          // Playing rooms get the longer threshold; the partial updatedAt
          // touch from live polls keeps them far from either cutoff.
          if (room.status==='playing' && room.updatedAt.toMillis()>playingCutoff) return false;
          await removeRoom(tx,db,doc.id,room.memberUids);
          return true;
        });
        if(removed)invalidateRoom?.(doc.id);
        return removed;
      });
      // No activeRooms pointer scan: every reader (activeRoom, createRoom,
      // joinRoom, equipItem) verifies the room and membership before
      // trusting a pointer, and pointers are overwritten on the next
      // create/join and deleted on leave, room removal and account deletion.
      // Scanning up to 40 pointers every 15 minutes only burned reads.
      hasRunFull = true;
    } catch (error) { failure(error); }
    finally {
      state.running = false;
      state.lastRun = Date.now();
      if (rerun) { rerun=false; setImmediate(run); }
    }
    return snapshot();
  }
  function request(forceExpiry=false) {
    if(forceExpiry)nextExpirySweep=0;
    // An explicit request (admin cleanup, queued account deletion) always
    // runs a full cycle, never an idle skip.
    forceNext=true;
    if (state.running) rerun=true;
    else void run();
  }
  return {run,request,snapshot};
}

module.exports = {createMaintenance, INTERVAL_MS};
