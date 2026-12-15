import assert from 'node:assert/strict';
import test from 'node:test';
import { navigatePage, pageLocation } from './desktop-page.mjs';
import { NativeTargetManager } from './native-cdp-driver.mjs';

const origin = 'https://example.test';
const ws = {origins:new Set([origin])};
const urls = [origin, origin+'/next#fragment', 'http://example.test', 'https://other.test',
  'https://user@example.test', 'https://example.test:8443', 'data:text/html,hi', 'not a URL'];

// Enumerate pairs of adjacent entries. No navigation command may refer to
// an entry from a different history read than the one that was authorized.
test('history dispatch consumes only the authorized entry, once, in either direction', async () => {
  for (const direction of [-1,1]) for (const url of urls) for (const changed of [false,true]) {
    const index = 1+direction, action = direction === 1 ? 'forward' : 'back';
    const entries = [{id:1,url:origin},{id:2,url:origin},{id:3,url:origin}];
    entries[index].url = url;
    const allowed = urls.indexOf(url)<2;
    let reads = 0, currentIndex = 1;
    const sent = [];
    const nativePage = {
      documentGeneration:0, async enablePageEvents() {},
      async evaluate() { assert.ok(sent.length, 'no-op must not wait for a navigation'); return 'complete'; },
      async info() { return {url:entries[currentIndex].url}; },
      async send(method, params) {
        if (method === 'Page.getNavigationHistory') {
          if (++reads === 2 && changed) entries[index] = {id:99, url:urls[3]};
          return {entries:structuredClone(entries),currentIndex};
        }
        assert.equal(method,'Page.navigateToHistoryEntry');
        sent.push(params.entryId);
        currentIndex = index;
        this.documentGeneration++;
      },
    };
    const result = await navigatePage(ws,{page:{}, nativePage},action,undefined,()=>{});
    assert.deepEqual(sent,allowed ? [index+1] : [],JSON.stringify({direction,url,changed}));
    assert.equal(result.url, !allowed ? origin+'/' : changed ? '' : new URL(url).href);
    assert.equal(reads,allowed ? 2 : 1);
  }
});

test('history disclosure agrees across both transports, including malformed and unapproved URLs', async () => {
  for (const url of urls) for (const currentIndex of [0,1,2]) {
    const session = {async send() { return {entries:[{url},{url},{url}],currentIndex}; }};
    const page = {context:()=>({newCDPSession:async()=>session})};
    const allowed = urls.indexOf(url)<2;
    for (const nativePage of [session,undefined]) {
      assert.deepEqual(await pageLocation(ws,{page,nativePage}),{
        url:allowed ? new URL(url).href : '',canGoBack:allowed && currentIndex>0,canGoForward:allowed && currentIndex<2,
      });
    }
  }
});

function managerFor(send) {
  let serial=0;
  return new NativeTargetManager({async send(method,params,session) {
    if (method === 'Target.attachToTarget') return {sessionId:'s'+(++serial)};
    if (method === 'Target.getTargets') return {targetInfos:[]};
    return send?.(method,params,session) ?? {};
  }});
}

test('late frame lookups never resurrect detached sessions or replace newer ones', async () => {
  for (const cause of ['detach','shutdown','replace']) {
    const gate = Promise.withResolvers();
    const tree = {frameTree:{frame:{id:'f'}}};
    const manager = managerFor((method,params,session)=>session==='old' ? gate.promise : tree);
    const attach = sessionId => manager.handleEvent({method:'Target.attachedToTarget',
      params:{sessionId,targetInfo:{targetId:'t',type:'iframe'}}});
    attach('old');
    if (cause==='shutdown') await manager.close();
    if (cause==='detach') manager.handleEvent({method:'Target.detachedFromTarget',params:{sessionId:'old'}});
    if (cause==='replace') attach('new');
    await new Promise(resolve=>setImmediate(resolve));
    gate.resolve(tree);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(manager.pageForFrame('f')?.sessionId,cause==='replace'?'new':undefined,cause);
  }
});

test('a late detach acknowledgement cannot discard a replacement page', async () => {
  const gate = Promise.withResolvers();
  const manager = managerFor(()=>gate.promise);
  const old = await manager.attach('t');
  const detach = manager.detach(old);
  manager.handleEvent({method:'Target.detachedFromTarget',params:{sessionId:old.sessionId}});
  const next = await manager.attach('t');
  gate.resolve({});
  await detach;
  assert.equal(manager.pages.get('t')?.sessionId,next.sessionId);
});

test('session events reach only the live page once through generated lifecycle traces', async () => {
  for (let seed=1;seed<=32;seed++) {
    const manager=managerFor(), live=new Map(), seen=[], sessions=[];
    let state=seed;
    const random=n=>((state=(Math.imul(state,1664525)+1013904223)>>>0)>>>8)%n;
    for(let step=0;step<120;step++) {
      const targetId=String(random(8)), event=random(5);
      if (event<=1) {
        const [page,other]=await Promise.all([manager.attach(targetId),manager.attach(targetId)]);
        assert.equal(page,other);
        if (!live.has(targetId)) {
          sessions.push(page.sessionId);
          live.set(targetId,page.sessionId);
          page.on('cdpEvent',()=>seen.push(page.sessionId));
        }
      } else if (event===2) {
        manager.handleEvent({method:'Target.targetDestroyed',params:{targetId}});
        live.delete(targetId);
      } else if (sessions.length) {
        const sessionId=sessions[random(sessions.length)];
        const target=[...live.keys()].find(key=>live.get(key)===sessionId);
        if(event===3) {
          manager.handleEvent({method:'Target.detachedFromTarget',params:{sessionId}});
          live.delete(target);
        } else {
          manager.handleEvent({method:'Runtime.bindingCalled',sessionId});
          assert.deepEqual(seen.splice(0),target===undefined?[]:[sessionId],JSON.stringify({seed,step}));
        }
      }
      assert.equal(manager.pages.size,live.size);
    }
  }
});

test('teardown during attachment cannot publish a defunct session', async () => {
  for(const kind of ['detachedFromTarget','targetDestroyed','reset']) {
    const gate=Promise.withResolvers(), started=Promise.withResolvers();
    const manager=new NativeTargetManager({async send(method) {
      if(method==='Target.attachToTarget') return {sessionId:'s'};
      if(method==='Target.getTargets') { started.resolve(); return gate.promise; }
      return {};
    }});
    const pending=manager.attach('t');
    await started.promise;
    if(kind==='reset') manager.reset();
    else manager.handleEvent({method:'Target.'+kind,params:{targetId:'t',sessionId:'s'}});
    gate.resolve({targetInfos:[]});
    await assert.rejects(pending,{code:'target_closed'});
    assert.equal(manager.pages.size,0);
    assert.equal(manager.sessions.size,0);
  }
});

// 695f920, 9478f92. Only a top-level commit or route change can satisfy a
// navigation wait. Context loss and child frames are not main-frame commits.
test('navigation counters track exactly the committed main-frame events in all traces of length four', async () => {
  const manager=managerFor();
  const page=await manager.attach('t');
  page.mainFrameId='main';
  const events=[
    ['Page.frameNavigated',{frame:{id:'main',url:origin}}],
    ['Page.navigatedWithinDocument',{frameId:'main'}],
    ['Page.frameNavigated',{frame:{id:'child',parentId:'main'}}],
    ['Page.navigatedWithinDocument',{frameId:'child'}],
    ['Runtime.executionContextDestroyed',{executionContextId:1}],
    ['Page.frameStartedLoading',{frameId:'main'}],
  ];
  for(let trace=0;trace<events.length**4;trace++) {
    let n=trace;
    const expected={...page.navigation};
    for(let step=0;step<4;step++) {
      const i=n%events.length;
      n=Math.floor(n/events.length);
      const [method,params]=events[i];
      manager.handleEvent({method,params,sessionId:page.sessionId});
      if(i===0) expected.documents++;
      if(i===1) expected.routes++;
      assert.deepEqual(page.navigation,expected,JSON.stringify({trace,step}));
    }
  }
});

test('navigation rejects handoff while enabling events, never replays a possibly executed history step',async()=>{
  for(const action of ['go','reload','back','forward']) for(const handoff of [true,false]) {
    let lost=false, writes=0;
    const page={documentGeneration:1, navigation:{routes:0},manager:{
      forget(){assert.fail('must not retry a non-idempotent history step');}},
      async enablePageEvents(){lost=handoff;},
      async navigate(){writes++;this.navigation.routes++;},
      async send(method) {
        if(method==='Page.getNavigationHistory')return {entries:[1,2,3].map(id=>({id,url:origin})),currentIndex:1};
        writes++;
        if(action==='reload') this.documentGeneration++;
        else throw new Error('detached during command');
      },
      async evaluate(){return 'complete';}};
    const operation=navigatePage(ws,{page:{},nativePage:page},action,action==='go'?origin:undefined,
      ()=>{if(lost) throw new Error('stale_control');});
    if(handoff)await assert.rejects(operation,/stale_control/);
    else if(action==='back'||action==='forward')await assert.rejects(operation,/detached/);
    else assert.equal((await operation).url,origin+'/');
    assert.equal(writes,Number(!handoff));
  }
});
