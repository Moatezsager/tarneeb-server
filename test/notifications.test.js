'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createNotifications}=require('../notifications');

test('shutdown drains notification waits and prevents new long polls',async()=>{
  const hub=createNotifications(),controller=new AbortController();
  const cursor=hub.wait('a','',controller.signal).cursor;
  const waits=['a','b'].map(uid=>hub.wait(uid,cursor,controller.signal));
  try{
    hub.close();
    const replies=await Promise.all(waits);
    assert(replies.every(reply=>reply.retry===8&&reply.events.length===0));
    hub.close();
    hub.publish('a',{kind:'friends',name:'ignored after shutdown'});
    const next=hub.wait('a',cursor,controller.signal);
    assert.equal(typeof next.then,'undefined');
    assert.equal(next.retry,8);
    assert.deepEqual(next.events,[]);
  }finally{controller.abort();}
});

test('publish and client abort still release ordinary notification waits',async()=>{
  const hub=createNotifications(),controller=new AbortController();
  const cursor=hub.wait('a','',controller.signal).cursor;
  const pending=hub.wait('a',cursor,controller.signal);
  hub.publish('a',{kind:'friends',name:'friend'});
  const reply=await pending;
  assert.equal(reply.events[0].name,'friend');
  const waiting=hub.wait('a',reply.cursor,controller.signal);
  controller.abort();
  assert.deepEqual((await waiting).events,[]);
});
