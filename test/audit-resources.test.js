'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {gunzipSync}=require('node:zlib');
const http=require('node:http');
const {createHttpServer}=require('../http');
test('large JSON replies are gzipped when the client accepts it',async t=>{
  const execute=async()=>({room:{chat:'x'.repeat(2000)}});
  const server=createHttpServer({auth:{verifyIdToken:async()=>({uid:'p'})},execute,admin:async()=>({}),adminUids:new Set(),origin:'https://fixture.invalid'});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const body=JSON.stringify({data:{op:'poll'}});
  const res=await new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/online',method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer t','Accept-Encoding':'gzip','Content-Length':Buffer.byteLength(body)}},
      r=>{const chunks=[];r.on('data',c=>chunks.push(c));r.on('end',()=>resolve({headers:r.headers,raw:Buffer.concat(chunks)}));});
    req.on('error',reject);req.end(body);
  });
  assert.equal(res.headers['content-encoding'],'gzip');
  assert.ok(res.raw.length<500);
  assert.equal(JSON.parse(gunzipSync(res.raw)).result.room.chat.length,2000);
});
