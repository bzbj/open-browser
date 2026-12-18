import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { launchBrowser } from './control.mjs';
import { launchNativeBrowser, createNativeBrowserSurface } from './native-browser-host.mjs';
import { BrowserService } from './engine-service.mjs';
import { ReceiptStore, durableOutcome } from './receipt-store.mjs';
import { OutputStore } from './output-store.mjs';

test('archived outputs remain accessible after a full page of recovery records', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const root = await mkdtemp(path.join(tmpdir(),'ob-archived-outputs-'));
  t.after(() => rm(root,{recursive:true, force:true}));
  const workspaceId = randomUUID();
  service.outputs = new OutputStore(root);
  const source = path.join(root,'result');
  await writeFile(source,'delivered result');
  const registered = await service.outputs.publishFile(workspaceId,source,'registered.txt');
  const unregistered = await service.outputs.publishFile(workspaceId,source,'unregistered.txt');
  const outputId = registered.id;
  for (let page = 0; page < 100; page++)
    service.store.remember('owner',workspaceId,'page',String(page));
  service.store.remember('owner',workspaceId,'output',outputId);
  assert.deepEqual(await service.call('listOutputs',{workspaceId},'owner'), [registered]);
  const read = await service.call('readOutput',{workspaceId,outputId},'owner');
  assert.equal(Buffer.from(read.data,'base64').toString(),'delivered result');
  await assert.rejects(service.call('readOutput',{workspaceId,outputId:unregistered.id},'owner'), {code:'workspace_not_found'});
  await assert.rejects(service.call('listOutputs',{workspaceId},'other'), {code:'workspace_not_found'});
});

test('site verification records the affected page and ignores late responses after release', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const {workspaceId} = await service.call('createWorkspace',{name:'Notification'},'owner');
  const ws = service.workspaces.get(workspaceId);
  const page = Object.assign(new EventEmitter(), {
    isClosed:()=>false, url:()=>'https://example.test/', close:async()=>{},
  });
  const tab = service.register(ws,page);
  const headers = {'cf-mitigated':'challenge'};
  const response = {request:()=>({resourceType:()=>'document'}), allHeaders:async()=>headers, url:page.url, status:()=>403};
  page.emit('response',response);
  await tick();
  const events = () => service.store.events('owner',workspaceId).events.filter(e=>e.kind==='security');
  assert.deepEqual(events().map(e=>[e.pageId,e.state]), [[tab.id,'human_verification_required']]);
  const pending = Promise.withResolvers();
  page.emit('response',{...response, allHeaders:()=>pending.promise});
  tab.unregister();
  pending.resolve(headers);
  await tick();
  assert.equal(events().length,1);
});

test('Google Search verification pauses only managed work and survives unrelated tabs', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const search = 'https://www.google.com/search?q=13';
  const challenge = 'https://www.google.com/sorry/index?continue=private-search&q=private-token';
  const add = (ws, url) => {
    const frame = {url:()=>url};
    const page = Object.assign(new EventEmitter(), {
      isClosed:()=>false, url:frame.url, mainFrame:()=>frame, title:async()=>'', close:async()=>{},
      commit(next) { url=next; this.emit('framenavigated',frame); },
    });
    return service.register(ws,page);
  };
  service.open = async ws => {
    const tab=add(ws,search);
    tab.page.commit(challenge);
    return {workspaceId:ws.id, pageId:tab.id};
  };
  const handle=await service.call('open',{name:'Search',url:search},'owner');
  const ws=service.workspaces.get(handle.workspaceId);
  const tab=ws.pages.get(handle.pageId);
  const state=()=>service.call('getWorkspace',{workspaceId:ws.id},'owner');
  const blocked=await state();
  assert.equal(blocked.activity.securityChallenge?.provider,'google');
  const recovery=async()=> (await service.call('getRecoverySummary',{workspaceId:ws.id},'owner')).pages;
  assert.equal(blocked.nextAction,'handOff');
  assert.equal((await service.call('getWorkspace',{},'owner'))[0].nextAction,'handOff');
  assert.deepEqual((await recovery()).map(p=>[p.next,p.nextAction]),[['handOff','handOff']]);
  assert.equal(blocked.pages[0].readyForAgent,false);
  assert.doesNotMatch(JSON.stringify(blocked),/private-search|private-token/);
  const receipt = {operationId:'submit', state:'outcome_unknown', error:'inspect_before_retry'};
  ws.operations.set(receipt.operationId, {pageId:tab.id, receipt});
  const read = () => service.call('getOperation', {...handle,operationId:receipt.operationId}, 'owner');
  const {diagnostic} = await read();
  assert.equal(diagnostic.nextAction,'check_site_result');
  assert.deepEqual(await read(), {...receipt, diagnostic, needsHumanVerification:true, nextAction:'handOff'});
  const other=add(ws,search);
  other.page.commit('https://www.google.com/search?q=another');
  assert.throws(()=>service.requireControl(ws,ws.generation),{code:'human_verification_required'});
  assert.equal((await service.handOff(ws,tab.id,false)).mode,'human');
  assert.equal((await read()).nextAction, 'wait_for_agent_control');
  assert.equal((await state()).nextAction,'wait_for_agent_control');
  assert.ok((await recovery()).every(p=>p.next==='wait_for_agent_control' && p.nextAction===p.next));
  await assert.rejects(service.returnToAgent(ws),{code:'human_verification_required'});
  assert.equal(ws.mode,'human');
  tab.page.commit(search);
  assert.equal((await service.returnToAgent(ws)).mode,'agent');
  assert.deepEqual(await read(), {...receipt,diagnostic});
  assert.equal((await state()).nextAction,'reattachPage');
  assert.ok((await recovery()).every(p=>p.next==='observe' && p.nextAction==='reattachPage'));
  for (const url of ['https://www.google.com.example.test/sorry/index', 'https://example.test/sorry/index',
      'https://www.google.com/search?q=/sorry/index', 'https://www.google.com/sorry/index-copy']) {
    tab.page.commit(url);
    assert.equal((await state()).activity.needsHumanVerification,false);
  }
  tab.page.commit(challenge);
  other.page.commit(challenge);
  tab.unregister();
  assert.equal((await state()).activity.needsHumanVerification,true);
  other.unregister();
  assert.equal((await state()).activity.needsHumanVerification,false);
});

test('a pending Google verification stops the same client replaying a search in another shared workspace', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const url = 'https://www.google.com/search?q=private%20query';
  const challenge = 'https://www.google.com/sorry/index?continue=' +
    encodeURIComponent(url + '&sei=temporary') + '&q=private-token';
  let current = challenge;
  const frame = {url:()=>current};
  const page = Object.assign(new EventEmitter(), {
    isClosed:()=>false, url:frame.url, mainFrame:()=>frame, title:async()=>'', close:async()=>{},
  });
  const create = async name => (await service.call('createWorkspace',{name},'owner')).workspaceId;
  const original = service.workspaces.get(await create('Original'));
  const tab = service.register(original,page);
  const workspaceId = await create('Other');
  let navigations = 0;
  service.open = async ws => ({workspaceId:ws.id,pageId:String(++navigations)});
  const search = (target=url, owner='owner') => service.call('open',{name:'Search',url:target},owner);
  const openPage = () => service.call('open',{workspaceId,url},'owner');
  const blocked = {code:'human_verification_required'};
  await assert.rejects(search(),blocked);
  await assert.rejects(openPage(),blocked);
  await service.handOff(original,tab.id,false);
  await assert.rejects(search(url.replace('%20','+')),blocked);
  const addressBar = url + '&oq=private+query&gs_lcrp=suggestion&sourceid=chrome&source=chrome.ob&ie=UTF-8';
  await assert.rejects(search(addressBar),blocked);
  current = 'https://www.google.com/sorry/index?continue=' + encodeURIComponent(addressBar + '&sei=temporary');
  await assert.rejects(openPage(),blocked);
  await assert.rejects(search(addressBar.replace('suggestion','another')),blocked);
  assert.equal(navigations,0);
  assert.equal(service.workspaces.size,2);
  assert.doesNotMatch(JSON.stringify(await service.call('getWorkspace',{},'owner')),/private|temporary/);
  await search(url,'another-owner');
  await search(url+'&start=10');
  await search(url+'&udm=2');
  await search(url+'&hl=en');
  await search(url+'&q=another');
  await search('https://www.google.com/search?q=other');
  await search('https://www.google.com.example.test/search?q=private%20query');
  assert.equal(navigations,7);
  current = url;
  page.emit('framenavigated',frame);
  await openPage();
  current = challenge;
  page.emit('framenavigated',frame);
  tab.unregister();
  await search();
  assert.equal(navigations,9);
});

test('native Chromium distinguishes manual takeover from temporary verification in an offline fixture', async t => {
  // Fail closed even if the local fixture fails to intercept a request.
  const host = await launchNativeBrowser({headless:true, args:['--proxy-server=http://127.0.0.1:0']});
  const {browser} = await createNativeBrowserSurface(host);
  const page = await browser.newPage();
  const service = new BrowserService(browser, {sharedContext:page.context()});
  t.after(async () => { await service.shutdown(); await browser.close(); });
  const origin = 'https://www.google.com';
  const {workspaceId} = await service.call('createWorkspace', {name:'Offline fixture',allowedOrigins:[origin]}, 'owner');
  const ws = service.workspaces.get(workspaceId);
  const tab = service.register(ws,page);
  await service.ensureNativeAdapter();
  tab.targetId=page.nativePage.targetId;
  let redirects = 0;
  // Intercept every request locally. No Google searches or verification requests leave this fixture.
  await page.route('*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/offline-fixture') {
      redirects++;
      const destination = encodeURIComponent(origin +
        '/search?q=offline&oq=offline&gs_lcrp=local&sourceid=chrome&source=chrome.ob&ie=UTF-8&sei=local');
      return route.fulfill({status:302, headers:{location:origin+'/sorry/index?continue='+destination}});
    }
    return route.fulfill({status:url.pathname==='/sorry/index' ? 429 : 200,
      contentType:'text/html',body:'<title>Local fixture</title>' + (url.pathname==='/search'?'<main id=search>Offline result</main>':'')});
  });
  const navigate = async (expectedPath, action) => {
    // The target URL can lag behind the frame event. Read the committed
    // main document, not a mutable URL sampled by a one-shot listener.
    const current = async () => (await page.nativePage.frameTree()).frame;
    const previous = (await current()).loaderId;
    const deadline = performance.now() + 15000;
    const matches = url => url?.origin === origin && url.pathname === expectedPath;
    try {
      await action();
      let frame = await current();
      while (!frame.loaderId || frame.loaderId === previous || frame.loaderId !== page.nativePage.mainLoaderId ||
             !matches(URL.parse(frame.url)) || !matches(URL.parse(page.url()))) {
        if (performance.now() >= deadline) {
          throw new Error('Timed out waiting for main document' +
            ' (newLoader=' + (frame.loaderId !== previous) + ', event=' + (frame.loaderId === page.nativePage.mainLoaderId) +
            ', frame=' + matches(URL.parse(frame.url)) + ', target=' + matches(URL.parse(page.url())) + ')');
        }
        // A late target update can leave the cached URL stale even after commit.
        if (!matches(URL.parse(page.url()))) await page.refreshInfo();
        await sleep(25);
        frame = await current();
      }
      await page.waitForLoadState('load');
      assert.equal((await current()).loaderId, frame.loaderId);
      assert.equal(new URL(page.url()).pathname, expectedPath);
    } catch (cause) {
      throw new Error('Offline fixture navigation failed for ' + expectedPath + ': ' + cause.message, {cause});
    }
  };
  const commit = path => navigate(path === '/offline-fixture' ? '/sorry/index' : new URL(path,origin).pathname,
    () => page.goto(origin+path));
  // Finish the new target's initial blank document before the first intercepted request.
  await page.waitForLoadState('load');
  // A successful first document may navigate again after open has returned.
  await commit('/local-start');
  const recoveryAction = async () => (await service.call('getRecoverySummary',{workspaceId},'owner')).pages[0].nextAction;
  assert.equal(await recoveryAction(),'reattachPage');
  await navigate('/sorry/index', () => page.evaluate(() => { location.replace('/offline-fixture'); }));
  assert.equal(redirects,1);
  assert.equal(await page.title(),'Local fixture');
  await tick();
  assert.equal(ws.securityChallenge?.provider,'google');
  assert.equal(ws.securityChallenge.status,429);
  assert.equal(await recoveryAction(),'handOff');
  await assert.rejects(service.call('open',{name:'Retry',url:origin+'/search?q=offline'},'owner'),
    {code:'human_verification_required'});
  assert.equal(service.workspaces.size,1);
  await assert.rejects(service.call('observe',{workspaceId,pageId:tab.id},'owner'),{code:'human_verification_required'});
  await service.handOff(ws,tab.id,false);
  await commit('/done');
  assert.equal(ws.mode,'human');
  assert.equal(await recoveryAction(),'wait_for_agent_control');
  assert.equal((await service.returnToAgent(ws)).mode,'agent');
  assert.equal(await recoveryAction(),'reattachPage');
  assert.equal(redirects,1);

  // Simulate the site returning the user to a result after manual verification.
  await commit('/offline-fixture');
  await service.call('handOff',{workspaceId},'owner');
  assert.equal(ws.mode,'human');
  await commit('/search?q=offline');
  const view=await service.call('reattachPage',{workspaceId,pageId:tab.id,waitMs:5500},'owner');
  assert.match(view.text,/Offline result/);
  assert.equal(ws.mode,'agent');
  assert.equal(redirects,2);
});

test('persisted receipts recover dispatched and undispatched states, with bounded cursor queries', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'open-browser-receipts-'));
  const db = path.join(directory, 'receipts.db');
  let store = new ReceiptStore(db);
  t.after(async () => {
    if (store.db.isOpen) store.close();
    await rm(directory,{recursive:true,force:true,maxRetries:5});
  });
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2);
  const r = {operationId:'one',state:'running',phase:'dispatching',totalSteps:2,stepKind:'click',completedSteps:1,snapshot:'PRIVATE-PAGE',value:'PRIVATE-SECRET',
    outcome:{after:{documentId:'document-1',verifiedAt:'2026-12-06T00:00:00.000Z',textChanged:true,
      text:'safe result',changed:[{ref:'@save',role:'button',name:'Save',pressed:true}],added:[],removed:[]}}};
  store.save('owner','space','first',r,true);
  store.save('owner','space','second',{...r,operationId:'two'},false);
  assert.doesNotMatch((await readFile(db + '-wal')).toString(), /PRIVATE-/);
  store.close();
  store = new ReceiptStore(db);
  assert.equal(store.get('owner','space','one').receipt.state, 'outcome_unknown');
  assert.equal(store.get('owner','space','one').receipt.phase, 'outcome_unknown');
  assert.equal(store.get('owner','space','one').receipt.totalSteps, 2);
  assert.equal(store.get('owner','space','one').receipt.stepKind, 'click');
  assert.equal(store.get('owner','space','two').receipt.state, 'cancelled');
  assert.deepEqual(store.get('owner','space','one').receipt.outcome.after.changed,
    [{ref:'@save',role:'button',name:'Save',pressed:true}]);
  assert.equal(store.get('other','space','one'), null);
  assert.throws(() => store.save('owner','space','other',r), {code:'operation_id_conflict'});
  const first = store.list('owner','space',0,1);
  assert.equal(first.operations.length,1);
  assert.equal(store.list('owner','space',first.nextCursor,1).operations[0].operationId,'two');
  assert.doesNotMatch((await readFile(db)).toString(), /PRIVATE-/);
  store.clear('space');
  assert.deepEqual(store.events('owner','space').events,[]);
});

test('durable outcomes keep only bounded redacted post-action fields', () => {
  const outcome = durableOutcome({after:{documentId:'doc',verifiedAt:'2026-12-06T00:00:00.000Z',textChanged:true,
    text:'x'.repeat(5000),changed:Array.from({length:100},(_,i)=>({ref:'@'+i,role:'button',name:'Save '+i,value:'secret'})),
    added:[],removed:[],credential:'PRIVATE'}});
  assert.ok(outcome);
  assert.ok(outcome.after.text.length <= 512);
  assert.ok(outcome.after.changed.length <= 64);
  assert.doesNotMatch(JSON.stringify(outcome),/PRIVATE|secret|credential|value/);
  assert.ok(JSON.stringify(outcome).length <= 16384);
});

test('workspace history export pages both success and failure records without sensitive fields', () => {
  const store = new ReceiptStore();
  for (let index = 0; index < 3; index++) {
    store.save('owner', 'history', `digest-${index}`, {
      operationId: `operation-${index}`, pageId: `page-${index}`,
      state: index === 1 ? 'failed' : 'completed', phase: index === 1 ? 'failed' : 'completed',
      totalSteps: 1, stepKind: 'click', completedSteps: 1,
      error: index === 1 ? 'navigation_failed' : undefined,
      navigation: 'document_committed', value: 'PRIVATE-PASSWORD',
      outcome: {after: {text: 'PRIVATE-PAGE-CONTENT', documentId: 'doc'}}
    });
    store.event('owner', 'history', 'custom', index === 1 ? 'failed' : 'completed',
      `operation-${index}`, 1, {pageId: `page-${index}`, resourceId: 'safe-kind'});
  }
  const first = store.exportHistory('owner', 'history', {limit: 2, maxItems: 2});
  assert.equal(first.operations.length, 2);
  assert.equal(first.events.length, 2);
  assert.equal(first.truncated, true);
  assert.ok(first.nextOperationsCursor > 0);
  assert.ok(first.nextEventsCursor > 0);
  assert.ok(first.operations.some(item => item.state === 'completed'));
  assert.ok(first.operations.some(item => item.state === 'failed'));
  assert.equal(first.operations[0].outcome.after.text, undefined);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE-PASSWORD|PRIVATE-PAGE-CONTENT/);
  const second = store.exportHistory('owner', 'history', {
    operationsAfter: first.nextOperationsCursor, eventsAfter: first.nextEventsCursor,
    limit: 2, maxItems: 10,
  });
  assert.equal(second.operations.length, 1);
  assert.equal(second.events.length, 4);
  assert.equal(second.nextOperationsCursor, null);
  assert.equal(second.nextEventsCursor, null);
  assert.equal(second.truncated, false);
  assert.deepEqual(store.exportHistory('other', 'history', {limit: 10}).operations, []);
  assert.throws(() => store.exportHistory('owner', 'history', {limit: 101}), {code: 'invalid_params'});
  store.close();
});

test('service export route adds bounded metadata and remains a read-only query', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const {workspaceId} = await service.call('createWorkspace', {name:'History export'}, 'owner');
  service.store.save('owner', workspaceId, 'digest', {
    operationId:'history-operation', state:'completed', phase:'completed',
    totalSteps:1, completedSteps:1,
  });
  service.store.save('owner', workspaceId, 'digest-2', {
    operationId:'history-operation-2', state:'failed', phase:'failed',
    totalSteps:1, completedSteps:0, error:'navigation_failed',
  });
  const result = await service.call('exportWorkspaceHistory', {
    workspaceId, limit:1, maxItems:1,
  }, 'owner');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.workspaceId, workspaceId);
  assert.equal(result.retention.retentionDays, 7);
  assert.deepEqual(result.range, {operationsAfter:0, eventsAfter:0, limit:1, maxItems:1});
  assert.equal(result.operations[0].operationId, 'history-operation');
  assert.equal(result.truncated, true);
  assert.equal((await service.call('getWorkspace', {workspaceId}, 'owner')).workspaceId, workspaceId);
});

test('5000 scheduled operations execute FIFO on each workspace under a global cap', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {
    sharedContext:{},concurrency:4 });
  t.after(() => service.shutdown());
  const spaces = [];
  for (let i=0;i<8;i++) {
    const w = await service.call('createWorkspace',{name:'测试任务'},'load');
    spaces.push(service.workspaces.get(w.workspaceId));
  }
  let active=0,peak=0;
  const counts=Array(8).fill(0);
  for (let batch=0;batch<25;batch++) {
    const tasks=[];
    for(let n=0;n<25;n++) for(let i=0;i<8;i++) {
      const expected=batch*25+n;
      tasks.push(service.enqueue(spaces[i],async()=>{
        assert.equal(counts[i]++,expected);
        peak=Math.max(peak,++active);
        await tick();
        active--;
      },{kind:'observe'}));
    }
    await Promise.all(tasks);
  }
  assert.equal(peak,4);
  assert.deepEqual(counts,Array(8).fill(625));
});

test('100 real action, timeout, retry and handoff rounds preserve receipts and keep user result pages', async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'open-browser-delivery-'));
  const journalPath=path.join(dir,'receipts.db');
  const server=createServer((req,res)=>res.writeHead(200,{'content-type':'text/html'})
    .end('<button onclick="window.submits=(window.submits||0)+1">submit</button><input type="password">'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await launchBrowser();
  const released=[];
  let service=new BrowserService(browser,{journalPath,releaseTab:async(page,ws,id)=>released.push(id)});
  t.after(async()=>{
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const call=(m,p,actor='owner')=>service.call(m,p,'owner',actor);
  const ws=await call('createWorkspace',{name:'测试任务',allowedOrigins:[origin]});
  const work=await call('open',{workspaceId:ws.workspaceId,url:origin});
  const another=await call('open',{workspaceId:ws.workspaceId,url:origin});
  const internal=service.workspaces.get(ws.workspaceId);
  const page=internal.pages.get(work.pageId).page;
  let expected=0, last;
  for(let n=0;n<100;n++) {
    // Native refs are scoped to the observing actor. The dispatched operation
    // below intentionally runs as the delegate, so bind the observation to
    // that same actor before issuing the action.
    const snap=await call('observe',work,'delegate');
    const action=n%4===0?{kind:'wait',text:'never',timeoutMs:15}:
      {kind:'click',ref:snap.elements.find(el=>el.role==='button').ref};
    const params={...work,operationId:'race-'+n,documentId:snap.documentId,controlGeneration:snap.controlGeneration,actions:[action]};
    if(n%4===1) await page.locator('button').evaluate(el=>{el.disabled=true;});
    await call('act',params,'delegate');
    if(n%4===0 || n%4===2) await internal.tail;
    if(n%4===1) await sleep(15);
    const human=await call('takeControl',work);
    await assert.rejects(call('act',{...params,operationId:'while-human-'+n}),{code:'workspace_under_user_control'});
    const receipt=await call('getOperation',params);
    assert.deepEqual(await call('act',params),receipt);
    if(n%4===2) {assert.equal(receipt.state,'completed');expected++;}
    else if(n%4===0) assert.equal(receipt.error,'wait_timeout');
    else assert.equal(receipt.state,'cancelled');
    await page.locator('button').evaluate(el=>{el.disabled=false;});
    await call('returnToAgent',{...work,controlGeneration:human.controlGeneration});
    last=params;
  }
  assert.equal(await page.evaluate(()=>window.submits),expected);
  const snap=await call('observe',work);
  await call('act',{...work,operationId:'credential',documentId:snap.documentId,controlGeneration:snap.controlGeneration,
    actions:[{kind:'fillCredential',ref:snap.elements.find(e=>e.role==='textbox').ref,credentialRef:'pw'}]});
  await internal.tail;
  const request=(await call('getWorkspace',work)).activity.credentialRequest;
  await assert.rejects(call('resolveCredential',{...work,...request,documentId:'old',value:'private'}),{code:'stale_credential_request'});
  await call('takeControl',work);
  await assert.rejects(call('resolveCredential',{...work,...request,value:'private'}),{code:'stale_credential_request'});
  const finish={workspaceId:ws.workspaceId,operationId:'deliver',keepPageIds:[work.pageId]};
  await assert.rejects(call('finishWorkspace',finish),{code:'workspace_under_user_control'});
  const result=await call('hostFinishWorkspace',finish);
  assert.equal(result.state,'completed');
  assert.deepEqual(result.keptPageIds,[work.pageId]);
  assert.deepEqual(result.closedPageIds,[another.pageId]);
  // Both result and temporary tabs leave their native group before the latter closes.
  assert.deepEqual(released,[work.pageId,another.pageId]);
  assert.equal(page.isClosed(),false);
  await service.shutdown();
  service=new BrowserService(browser,{journalPath});
  assert.deepEqual(await call('finishWorkspace',finish),result);
  assert.deepEqual(await call('getOperation',finish),result);
  await assert.rejects(call('finishWorkspace',{...finish,keepPageIds:[]}),{code:'operation_id_conflict'});
  assert.equal((await call('act',last)).operationId,last.operationId);
  const {events,nextCursor}=await call('listEvents',{...work,limit:100});
  assert.ok(events.some(e=>e.kind==='operation'&&e.actorId==='delegate'));
  assert.ok((await call('listEvents',{...work,after:nextCursor,limit:100})).events[0].sequence>nextCursor);
  assert.equal((await service.call('listEvents',work,'other')).events.length,0);
});

test('a blocked page yields to another page and handoff waits for both lanes', async t => {
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(() => service.shutdown());
  const handle = await service.call('createWorkspace',{name:'测试任务'},'owner');
  const ws = service.workspaces.get(handle.workspaceId);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const started = [];
  const slow = service.enqueue(ws, () => { started.push('a'); return first.promise; }, {kind:'observe',pageId:'a'});
  const fast = service.enqueue(ws, () => { started.push('b'); return second.promise; }, {kind:'observe',pageId:'b'});
  await tick();
  assert.deepEqual(started,['a','b']);
  assert.equal((await service.call('getWorkspace',handle,'owner')).activity.running.length,2);
  let transferred=false;
  const result = service.call('takeControl',handle,'owner').then(()=>{transferred=true;});
  const work = Promise.allSettled([slow,fast]);
  first.resolve();
  await tick();
  assert.equal(transferred,false);
  second.resolve();
  await Promise.all([work,result]);
  assert.equal(ws.mode,'human');
});

test('5000 receipt-bearing commands remain pageable after the live operation cache evicts them', async t => {
  const nativeAdapter = {waitForCondition: async () => true, close: async () => {}};
  const service = new BrowserService({newBrowserCDPSession: async () => ({detach:async()=>{}})}, {sharedContext:{}, nativeAdapter});
  t.after(() => service.shutdown());
  const ws = await service.call('createWorkspace',{name:'测试任务',allowedOrigins:['http://test.local']},'owner');
  const scope = service.workspaces.get(ws.workspaceId);
  const page = {url:()=> 'http://test.local/',isClosed:()=>false,evaluate:async()=> 'ready',close:async()=>{}};
  scope.pages.set('target',{id:'target',page,title:'',documentId:'doc',unregister:()=>{}});
  const handle = {workspaceId:ws.workspaceId, pageId:'target', documentId:'doc',
    controlGeneration:scope.generation, actions:[{kind:'wait',text:'ready'}]};
  for(let base=0;base<5000;base+=100) {
    const batch=Array.from({length:100},(_,i)=>service.call('act',{...handle,operationId:'op-'+(base+i)},'owner'));
    await Promise.all(batch);
    await scope.tail;
  }
  assert.ok(scope.operations.size<=128);
  const original = await service.call('getOperation',{...handle,operationId:'op-0'},'owner');
  assert.equal(original.state,'completed');
  assert.deepEqual(await service.call('act',{...handle,operationId:'op-0'},'owner'),original);
  let cursor=0,count=0;
  do {
    const history=await service.call('listOperations',{...handle,after:cursor,limit:100},'owner');
    count+=history.operations.length;
    cursor=history.nextCursor;
  } while (cursor !== null);
  assert.equal(count,5000);
  service.store.db.prepare('UPDATE receipts SET expires=0 WHERE operation=?').run('op-0');
  await assert.rejects(service.call('getOperation',{...handle,operationId:'op-0'},'owner'),{code:'operation_not_found'});
});

test('action run budgets cover queue wait and execution without changing idempotency', async t => {
  const nativeAdapter = {waitForCondition: async () => false, close: async () => {}};
  const service = new BrowserService({newBrowserCDPSession: async () => ({detach:async()=>{}})}, {sharedContext:{}, concurrency:1, nativeAdapter});
  t.after(() => service.shutdown());
  const wsView = await service.call('createWorkspace', { name: '测试任务', allowedOrigins:['http://budget.test']}, 'owner');
  const ws = service.workspaces.get(wsView.workspaceId);
  const page = {url:()=> 'http://budget.test/', isClosed:()=>false, evaluate:async()=> 'ready', close:async()=>{}};
  const tab = {id:'budget-page', page, documentId:'budget-document', unregister:()=>{}};
  ws.pages.set(tab.id, tab);
  const handle = {workspaceId:ws.id, pageId:tab.id, documentId:tab.documentId, controlGeneration:ws.generation};
  const operationId = 'budget-operation';
  const submitted = await service.call('act', {...handle, operationId, timeoutMs:25,
    actions:[{kind:'wait', text:'never', timeoutMs:1000}]}, 'owner');
  assert.equal(submitted.state, 'queued');
  await ws.tail;
  const receipt = await service.call('getOperation', {workspaceId:ws.id, operationId}, 'owner');
  assert.equal(receipt.error, 'run_timeout');
  assert.deepEqual(await service.call('act', {...handle, operationId, timeoutMs:25,
    actions:[{kind:'wait', text:'never', timeoutMs:1000}]}, 'owner'), receipt);
  await assert.rejects(service.call('act', {...handle, operationId, timeoutMs:26,
    actions:[{kind:'wait', text:'never', timeoutMs:1000}]}, 'owner'), {code:'operation_id_conflict'});

  const barrier = Promise.withResolvers();
  const blocking = service.enqueue(ws,() => barrier.promise,{kind:'observe',pageId:tab.id});
  try {
    const params = {...handle,operationId:'cancel-queued',actions:[{kind:'wait',text:'ready'}]};
    assert.equal((await service.call('act',params,'owner')).state,'queued');
    const receipt = await service.call('cancelOperation',params,'owner');
    assert.equal(receipt.state,'cancelled');
    assert.equal(receipt.phase,'cancelled');
    const saved = service.store.get('owner',ws.id,params.operationId).receipt;
    assert.equal(saved.state,receipt.state);
    assert.equal(saved.phase,receipt.phase);
  } finally {
    barrier.resolve();
    await blocking;
    await ws.tail;
  }
});

test('idle expiry preserves assigned tabs, pending verification, credential requests and unresolved submissions until release', async t => {
  t.mock.timers.enable({ apis:['setInterval'] });
  const nativeAdapter = {
    targetState: async () => ({code:null}),
    nativeAction: async () => { throw new Error('Lost action acknowledgement'); },
    close: async () => {},
  };
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})},
    {sharedContext:{},idleTimeoutMs:1000,nativeAdapter});
  t.after(() => service.shutdown());
  const call = (method, params) => service.call(method, params, 'owner');

  async function setup(url = 'http://example.test/form') {
    const created = await call('createWorkspace',{name:'测试任务',allowedOrigins:['http://example.test']});
    const ws = service.workspaces.get(created.workspaceId);
    const page = new EventEmitter();
    let closed = false;
    const frame = {};
    Object.assign(page, {mainFrame:()=>frame, url:()=>url, isClosed:()=>closed,
      close:async()=>{closed=true; page.emit('close');}});
    const tab = service.register(ws,page);
    tab.targetId = 'native-' + ws.id;
    tab.nativeRefs = new Map([['input', 1]]);
    return {ws,tab,params:{workspaceId:ws.id,pageId:tab.id,controlGeneration:ws.generation,documentId:tab.documentId}};
  }

  const credential = await setup(), uncertain = await setup(), idle = await setup();
  const verification = await setup('https://www.google.com/sorry/index');
  const adopted = await setup();
  adopted.ws.singleTab = true;
  async function act(entry, action) {
    const params = {...entry.params, operationId:'op', actions:[action]};
    await call('act',params);
    await entry.ws.tail;
    return call('getOperation',params);
  }
  assert.equal((await act(credential,{kind:'fillCredential',ref:'input',credentialRef:'login'})).error,'credential_required');
  assert.equal((await act(uncertain,{kind:'fill',ref:'input',value:'draft'})).state,'outcome_unknown');
  // Subsequent successful reads can change the latest receipt; the review
  // protection belongs to the page until the user disposes of that result.
  await service.enqueue(uncertain.ws,async()=>{}, {kind:'observe',pageId:uncertain.tab.id});

  async function expire() {
    for (const ws of service.workspaces.values()) ws.lastActiveAt = Date.now() - 2000;
    for (const ws of service.workspaces.values()) {
      for (const method of ['getWorkspace','visualStatus','listDownloads','listUploads'])
        await service.call(method, {workspaceId:ws.id}, 'owner', 'desktop');
    }
    t.mock.timers.tick(1000);
    await tick();
    await sleep(25);
  }
  await expire();
  assert.equal(service.workspaces.has(idle.ws.id),false);
  assert.equal(service.workspaces.has(verification.ws.id),true);
  await call('closePage',verification.params);
  assert.equal(service.workspaces.has(adopted.ws.id),true);
  adopted.tab.unregister();
  assert.equal(service.workspaces.has(credential.ws.id),true);
  assert.equal(service.workspaces.has(uncertain.ws.id),true);
  await call('resolveCredential',{...credential.params,...credential.ws.credentialRequests.get(credential.tab.id),value:'bound'});
  await call('closePage',uncertain.params);
  await expire();
  assert.equal(service.workspaces.size,0);
  assert.equal((await call('getOperation',{...uncertain.params,operationId:'op'})).state,'outcome_unknown');
});

test('a lost response after a real click stays unknown and redelivery does not resubmit', async t => {
  const server = createServer((_req,res) => res.writeHead(200,{'content-type':'text/html'})
    .end('<button onclick="document.querySelector(\'output\').value++">Confirm</button><output>0</output>'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const browser = await launchBrowser();
  const service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'owner');
  const {workspaceId} = await call('createWorkspace',{name:'测试任务'});
  const page = await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port});
  const view = await call('observe',page);
  const workspace = service.workspaces.get(workspaceId);
  const tab = workspace.pages.get(page.pageId);
  const ref = view.elements.find(el => el.name === 'Confirm').ref;
  // Native-only actions dispatch through the CDP adapter and keep no legacy
  // locator handle in `tab.refs`. Make the real native click succeed, then
  // lose its acknowledgement to exercise the durable outcome-unknown path.
  const nativeAction = service.nativeAdapter.nativeAction.bind(service.nativeAdapter);
  service.nativeAdapter.nativeAction = async (...args) => {
    await nativeAction(...args);
    throw Error('lost driver acknowledgement');
  };
  const params = {...page, documentId:view.documentId, controlGeneration:view.controlGeneration,
    operationId:'confirm-once',actions:[{kind:'click',ref}]};
  await call('act',params);
  await workspace.tail;
  const receipt = await call('getOperation',params);
  assert.equal(receipt.state,'outcome_unknown');
  assert.equal(receipt.error,'inspect_before_retry');
  assert.deepEqual(await call('act',params),receipt);
  assert.equal(await tab.nativePage.evaluate("document.querySelector('output').textContent"), '1');
});

test('handoff commits ownership when the selected page closes, focus fails or the extension restarts', async t => {
  const browser = await launchBrowser();
  const service = new BrowserService(browser);
  t.after(async () => { await service.shutdown(); await browser.close(); });
  const {workspaceId} = await service.call('createWorkspace', { name: '测试任务' }, 'owner');
  const ws = service.workspaces.get(workspaceId);
  const page = await ws.context.newPage();
  let tab;
  for (let attempt = 0; attempt < 40 && !tab; attempt++) {
    tab = [...ws.pages.values()].find(item => item.page === page);
    if (!tab) await sleep(25);
  }
  assert.ok(tab, 'native page registration should follow the context page event');
  page.bringToFront = async () => { throw new Error('focus unavailable'); };
  service.groupTab = async () => { throw new Error('worker unavailable'); };
  assert.equal((await service.handOff(ws, tab.id)).mode, 'human');
  assert.throws(() => service.requireControl(ws, ws.generation), {code:'workspace_under_user_control'});
  assert.equal((await service.returnToAgent(ws)).mode, 'agent');
  page.bringToFront = () => page.close();
  assert.equal((await service.handOff(ws, tab.id)).mode, 'human');
});

test('only a temporary verification handoff resumes on a successful, idle result document',async t=>{
  const service=new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {sharedContext:{}});
  t.after(()=>service.shutdown());
  const origin='https://www.google.com';
  const {workspaceId}=await service.call('createWorkspace',{name:'Verify',allowedOrigins:[origin]},'owner');
  const ws=service.workspaces.get(workspaceId);
  let url=origin+'/sorry/index',idle=true;
  const frame={url:()=>url};
  const page=Object.assign(new EventEmitter(),{url:frame.url,mainFrame:()=>frame,
    isClosed:()=>false,title:async()=>'',close:async()=>{},bringToFront:async()=>{}});
  const tab=service.register(ws,page);
  page.nativePage={mainFrameId:'main',async send(method){
    if(method==='Page.createIsolatedWorld')return {executionContextId:5};
    if(method==='Runtime.evaluate')return {result:{value:idle}};
  }};
  const commit=async (next,status)=>{
    url=origin+next;
    const loaderId=randomUUID();
    page.emit('response',{url:frame.url,status:()=>status,request:()=>({resourceType:()=>'document'}),allHeaders:async()=>({}),loaderId,frameId:'main'});
    await tick();
    page.nativePage.mainLoaderId=loaderId;
    page.emit('framenavigated',frame);
    page.emit('domcontentloaded');
    await tick();await tick();
  };
  const control=method=>service.call(method,{workspaceId},'owner');
  await control('handOff');
  await commit('/search?q=test',200);
  assert.equal(ws.mode,'agent');
  for(const reason of ['manual','active','error','unrelated']){
    await commit('/sorry/index',429);
    await control(reason==='manual'?'takeControl':'handOff');
    idle=reason!=='active';
    await commit(reason==='unrelated'?'/account':'/search?q=test',reason==='error'?403:200);
    const view = await control('getWorkspace');
    assert.equal(view.pages[0].mode,'human',reason);
    assert.equal(view.mode,'human',reason);
    assert.equal(ws.mode,reason==='manual'?'agent':'human',reason);
    await assert.rejects(service.call('observe',{workspaceId,pageId:tab.id},'owner'),{code:'workspace_under_user_control'});
    await control('returnToAgent');
    assert.equal((await control('getWorkspace')).pages[0].mode,'agent',reason);
  }
  tab.unregister();
});

test('diagnosis and paged exports preserve owner, workspace, expiry and independent cursors', t => {
  const store = new ReceiptStore();
  t.after(() => store.close());
  for (const [owner, workspace] of [['a','one'], ['b','one'], ['a','two']]) {
    for (let i = 0; i < 13; i++) {
      const operationId = 'op-' + i;
      store.save(owner, workspace, operationId, {operationId, state:'completed',completedSteps:1});
      if (owner !== 'a' || workspace !== 'one' || i % 2)
        store.event(owner, workspace, 'dispatch', 'running', operationId);
    }
  }
  store.db.exec("UPDATE events SET expires=0 WHERE operationId='op-3' AND kind='dispatch'");
  for (let i = 0; i < 13; i++)
    assert.equal(store.receiptDetails('a',{workspaceId:'one',operationId:'op-'+i,diagnostic:true},store.get('a','one','op-'+i).receipt).diagnostic.dispatchRecorded, i % 2 === 1 && i !== 3);
  const all = store.exportHistory('a','one');
  assert.equal(all.operations.length, 13);
  assert.equal(all.events.length, 18);
  for (const limit of [1,2,4,10,100]) {
    const first = store.exportHistory('a','one',{limit,maxItems:7});
    const rest = store.exportHistory('a','one',{limit,operationsAfter:first.nextOperationsCursor,eventsAfter:first.nextEventsCursor});
    for (const key of ['operations','events']) assert.deepEqual([...first[key],...rest[key]],all[key]);
    assert.equal(rest.truncated,false);
  }
});

test('manual takeover isolates page queues, input guards and control generations', {timeout:5000}, async t => {
  const guards = [];
  const service = new BrowserService({newBrowserCDPSession:async()=>({detach:async()=>{}})}, {
    sharedContext:{}, concurrency:1, setInputGuard:async (tab, enabled) => guards.push([tab.id, enabled]),
  });
  const blocker = Promise.withResolvers();
  t.after(async () => { blocker.resolve(); await service.shutdown(); });
  const call = (method, params) => service.call(method, params, 'owner');
  const {workspaceId} = await call('createWorkspace', {name:'Two tabs',allowedOrigins:['https://example.org']});
  const ws = service.workspaces.get(workspaceId);
  const add = pageId => {
    const page = Object.assign(new EventEmitter(), {url:()=>'https://example.org/', title:async()=>'',
      isClosed:()=>false, bringToFront:async()=>{}, close:async()=>{}});
    service.register(ws,page,pageId);
    return {workspaceId, pageId};
  };
  const a = add('a');
  // Legacy clients may omit the page only when the target is unambiguous.
  const first = await call('takeControl', {workspaceId});
  assert.equal(first.mode,'human');
  const b = add('b');
  await assert.rejects(call('takeControl',{workspaceId}), {code:'page_not_found'});
  const view = () => call('getWorkspace',{workspaceId});
  const modes = async () => (await view()).pages.map(p => p.mode);
  assert.deepEqual(await modes(),['human','agent']);
  const bGeneration = (await view()).pages[1].controlGeneration;
  await call('returnToAgent',{...a, controlGeneration:first.controlGeneration});
  const running = service.enqueue(ws, () => blocker.promise, {kind:'observe',pageId:'b'});
  await tick();
  const queued = service.enqueue(ws, () => assert.fail('queued input escaped takeover'), {kind:'observe',pageId:'a'});
  const cancelled = assert.rejects(queued,{code:'operation_cancelled'});
  await tick();
  const humanA = await call('takeControl',a);
  await cancelled;
  assert.deepEqual(await modes(),['human','agent']);
  assert.equal((await view()).pages[1].controlGeneration,bGeneration);
  assert.deepEqual(guards,[['a',false],['a',true],['a',false]]);
  await assert.rejects(call('closeWorkspace',{workspaceId}), {code:'workspace_under_user_control'});
  blocker.resolve('completed');
  assert.equal(await running,'completed');
  const humanB = await call('takeControl',b);
  assert.deepEqual(await modes(),['human','human']);
  await assert.rejects(call('returnToAgent',{workspaceId}), {code:'page_not_found'});
  await assert.rejects(call('returnToAgent',{...b,controlGeneration:humanA.controlGeneration}),{code:'stale_control'});
  await call('returnToAgent',{...a,controlGeneration:humanA.controlGeneration});
  assert.deepEqual(await modes(),['agent','human']);
  assert.equal((await view()).pages[1].controlGeneration,humanB.controlGeneration);
  await call('returnToAgent',{...b,controlGeneration:humanB.controlGeneration});
  assert.deepEqual(await modes(),['agent','agent']);
  assert.deepEqual(guards.slice(3),[['b',false],['a',true],['b',true]]);
});
