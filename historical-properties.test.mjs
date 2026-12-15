import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { launchBrowser } from './control.mjs';
import { preparePersistentProfile } from './native-browser-config.mjs';
import { createNativeCdpAdapter, installNativeNetworkPolicy } from './native-cdp-adapter.mjs';
import { classifyExtensionFailure } from './chromium-host.mjs';
import { workspaceView, workspaceSyncView } from './workspace-state.mjs';
import { blockedRequests } from './network-policy.mjs';

const flags = [false,true];
const origin = 'https://example.test';
const asset = 'https://static.test';

// 95cf1f7, cd03b9e. Cover future entrypoints too.
test('every declared executable is a normalized, runnable Node entrypoint', async () => {
  const manifest = JSON.parse(await readFile(new URL('./package.json',import.meta.url)));
  for (const file of Object.values(manifest.bin)) {
    assert.equal(file,path.posix.normalize(file));
    assert.ok(!path.posix.isAbsolute(file) && !file.startsWith('../'));
    const target = new URL(file,import.meta.url);
    assert.match(await readFile(target,'utf8'), /^#!\/usr\/bin\/env node\r?\n/);
    if (process.platform!=='win32') assert.ok((await stat(target)).mode & 0o100,file);
  }
});

// b5d4636. Nondefault profiles must keep user settings during startup.
test('profile normalization is idempotent and preserves unrelated preferences', async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'ob-preferences-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(path.join(dir,'Default'));
  const file=path.join(dir,'Default','Preferences');
  for (const show_tab_groups of [undefined,false,true]) for (const sentinel of [null,0,'工作区',{x:[1,2]}]) {
    const marker = {sentinel,bookmark_bar:{show_tab_groups,other:sentinel},ack_existing_ntp_extensions:show_tab_groups};
    await writeFile(file,JSON.stringify(marker));
    marker.bookmark_bar.show_tab_groups=false;
    marker.ack_existing_ntp_extensions ??= true;
    for(let i=0;i<2;i++) {
      await preparePersistentProfile(dir);
      assert.deepEqual(JSON.parse(await readFile(file)),marker);
    }
  }
});

// 6cbe57b, ed34eb2. Independently enumerate presentation and authority states.
test('handoff, prompts, visual grants and extension diagnostics agree for every phase', () => {
  for (const mode of ['human','agent','transferring']) for (const queued of flags)
    for (const challenge of flags) for (const visual of flags) for (const credential of flags)
      for (const lost of flags) for (const synced of flags) {
        const tab={id:'p',page:{url:()=>origin,isClosed:()=>false},extensionSync:true,syncedGeneration:synced?'g':'old'};
        const ws={mode,id:'w',generation:'g',pages:new Map([['p',tab]]),origins:new Set([origin]),
          credentials:new Map(), guardLost:lost, securityChallenge:challenge?{provider:'test'}:null,
          jobs:new Set(queued?[{kind:'act',receipt:{state:'queued'}}]:[]),
          credentialRequests:new Map(credential?[['r',{id:'private'}]]:[]),
          recent:visual?{kind:'act',receipt:{state:'failed',error:'pixel_permission_required'}}:null};
        const view=workspaceView(ws);
        const phase=challenge?'needs_human_verification':queued?'queued':visual?'needs_visual_permission':credential?'needs_credential':'idle';
        assert.equal(view.activity.phase,phase);
        assert.equal(workspaceSyncView(ws).phase,phase);
        assert.equal(view.pages[0].readyForAgent,mode==='agent' && synced && !lost && !challenge);
        assert.equal(view.activity.credentialRequest,null);
        assert.equal(classifyExtensionFailure({dispatched:!queued}).code,queued?'host_unavailable':'host_timeout');
      }
});

// 743002c, 1271dde, 9478f92. Drive the actual event handler with request and redirect combinations.
test('network decisions stay scoped to session, origin, method, resource type and redirect destination', async () => {
  const conn=new EventEmitter(), calls=[], recordPage={};
  conn.send=async (method,params,options)=>{calls.push({method,params,options});return {cookies:[]};};
  const page={sessionId:'active',async send(){return {};}};
  const release=await installNativeNetworkPolicy(conn,page,{origins:new Set([origin]),resourceOrigins:new Set([asset]),recordPage});
  try {
    const urls=[origin,asset,'https://other.test','https://name:pw@example.test','http://example.test'];
    for (const sessionId of ['active','other']) for (const method of ['GET','HEAD','POST'])
      for (const resourceType of ['Document','Image','Font','Script','Media','Stylesheet']) for (const url of urls)
        for (const location of [null,'/local',...urls]) {
          const permits=value=>value===origin || (value===asset && method!=='POST' && !['Document','Script'].includes(resourceType));
          const allowed=permits(url) && (!location || location==='/local' || permits(location));
          calls.length=0;
          conn.emit('Fetch.requestPaused',{resourceType,requestId:'id',request:{url,method,
            headers:{Cookie:'private',Authorization:'private',Referer:'private',Accept:'*/*'}},
            ...(location && {responseStatusCode:302,responseHeaders:[{name:'Location',value:location}]})},{sessionId});
          const replies=calls.filter(c=>c.method.startsWith('Fetch.'));
          assert.equal(replies.length,sessionId==='active'?1:0);
          if (!replies.length) continue;
          const [reply]=replies;
          assert.equal(reply.options.sessionId,sessionId);
          assert.equal(reply.method,allowed?(location?'Fetch.continueResponse':'Fetch.continueRequest'):'Fetch.failRequest',
            JSON.stringify({method,resourceType,url,location}));
          if (allowed && url===asset && !location) assert.ok(!JSON.stringify(reply.params.headers).includes('private'));
          assert.ok(blockedRequests(recordPage).length<=16);
        }
  } finally { await release(); }
  assert.equal(conn.listenerCount('Fetch.requestPaused'),0);
});

// e96d504, 743002c. A repeated accessible name is not an identity.
test('frame refs stay injective across repeat observations of duplicate buttons',async t=>{
  const server=createServer((req,res)=>{
    const count=Number(req.url.slice(1)) || 1;
    res.writeHead(200,{'content-type':'text/html'});
    res.end(req.url.startsWith('/child')?'<button>Save</button>'.repeat(Number(req.url.slice(6))):
      '<button>Save</button><iframe src="/child'+count+'"></iframe>');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const base='http://127.0.0.1:'+server.address().port;
  const browser=await launchBrowser({headless:true});
  const context=await browser.newContext();
  const adapter=await createNativeCdpAdapter(browser,{portFile:browser.host.portFile});
  t.after(async()=>{await adapter.close();await context.close();await browser.close();});
  const page=await context.newPage();
  const session=await context.newCDPSession(page);
  const {targetInfo}=await session.send('Target.getTargetInfo');
  await session.detach();
  for (const count of [1,2,4,9]) {
    await page.goto(base+'/'+count);
    // goto resolves on the main document commit. Compare refs only after this
    // iteration's child document has finished loading.
    await page.waitForFunction(n => location.pathname === '/'+n &&
      document.querySelector('iframe')?.contentDocument?.querySelectorAll('button').length === n, count);
    const tab={targetId:targetInfo.targetId,page};
    const observe=async previous=>(await adapter.observeFrames(tab,[base],{limit:20,frameControls:true},previous)).frames;
    const first=await observe([]);
    const second=await observe(first);
    const refs=frames=>frames.flatMap(f=>f.elements.map(e=>e.ref));
    assert.equal(new Set(refs(second)).size,count);
    assert.deepEqual(refs(second),refs(first));
  }
});

// 1ce21d0, 30b3ad2. No browser means no usable connection or fallback.
test('startup notices early exits and missing binaries, preserves a supplied profile and fails closed',async t=>{
  const {launchNativeBrowser}=await import('./native-browser-host.mjs');
  const dir=await mkdtemp(path.join(tmpdir(),'ob-failed-host-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sentinel=path.join(dir,'keep');
  await writeFile(sentinel,'user data');
  for(const executablePath of [process.execPath,path.join(dir,'missing')]) {
    await assert.rejects(launchNativeBrowser({userDataDir:dir,executablePath,timeoutMs:1500}),
      {code:executablePath===process.execPath?'browser_start_failed':'ENOENT'});
    assert.equal(await readFile(sentinel,'utf8'),'user data');
  }
});

// 8c60c73. The durable index can arrive before the action badge.
test('popup selection is invariant under unrelated tab permutations and missing badge records', async () => {
  const {popupTarget}=await import('./browser-extension/popup-target.js');
  for (const badge of flags) for (const index of flags) for (const reverse of flags) for (const tabId of [0,1,135]) {
    const expected={workspaceId:'w',pageId:'p'};
    const slots=[['page:other:q',{tabId:tabId+1}],['tab:'+(tabId+1),{workspaceId:'other',pageId:'q'}]];
    if(badge) slots.push(['tab:'+tabId,expected]);
    if(index) slots.push(['page:w:p',{tabId}]);
    const values=Object.fromEntries(reverse?slots.reverse():slots);
    const store={get:async key=>key===null ? values : {[key]:values[key]}};
    assert.deepEqual(await popupTarget(store,tabId),badge||index?expected:undefined);
  }
});

// edc790b. Missing or blank configuration must still guard input.
test('stable input guard defaults to fallback, honors explicit modes and rejects unknown modes', async t => {
  const {chromiumHost,extensionId}=await import('./chromium-host.mjs');
  const original=process.env.OPEN_BROWSER_INPUT_GUARD;
  t.after(()=>{if(original===undefined) delete process.env.OPEN_BROWSER_INPUT_GUARD;else process.env.OPEN_BROWSER_INPUT_GUARD=original;});
  const context={serviceWorkers:()=>[{url:()=> 'chrome-extension://'+extensionId+'/worker.js',evaluate:async()=>17}]};
  for(const mode of [undefined,' ','fallback','native','off','invalid']) {
    if(mode===undefined) delete process.env.OPEN_BROWSER_INPUT_GUARD;
    else process.env.OPEN_BROWSER_INPUT_GUARD=' '+mode.toUpperCase()+' ';
    if(mode==='invalid') await assert.rejects(chromiumHost(context),{code:'invalid_input_guard_mode'});
    else {
      const host=await chromiumHost(context);
      assert.equal(host.inputGuardMode,mode?.trim()||'fallback');
      assert.equal(typeof host.withAgentInput,mode==='off'?'undefined':'function');
      host.stop();
    }
  }
});

// ed34eb2. A possibly executed action must never be diagnosed as safe to retry.
test('uncertain outcomes dominate all diagnostic advice without exposing payloads', async()=>{
  const {operationDiagnostic}=await import('./diagnostics.mjs');
  for(const error of [undefined,'stale_ref','invalid_params','operation_cancelled','run_timeout','origin_denied'])
    for(const dispatched of flags) for(const completedSteps of [0,1,32]) {
      const value=operationDiagnostic({state:'outcome_unknown',error,completedSteps,secret:'do-not-copy'},dispatched);
      assert.equal(value.nextAction,'check_site_result');
      assert.equal(value.dispatchRecorded,dispatched);
      assert.equal(value.completedSteps,completedSteps);
      assert.ok(!JSON.stringify(value).includes('do-not-copy'));
    }
});

// ef90293. Check both generated launcher templates, including argument forwarding.
test('every portable launcher selects the native service and forwards caller arguments',async()=>{
  const source=await readFile(new URL('./desktop/build-portable.mjs',import.meta.url),'utf8');
  for(const [entry,forward] of [['open-browser.cmd','%*'],['writeFile(launcher,','"$@"']]) {
    const launcher=source.split('\n').find(line=>line.includes(entry) && line.includes('service.mjs'));
    assert.ok(launcher,entry);
    for(const flag of ['OPEN_BROWSER_NATIVE_CDP','OPEN_BROWSER_NATIVE_LIFECYCLE'])
      assert.match(launcher,new RegExp(flag+':?=1'));
    assert.ok(launcher.includes('--chromium '+forward));
  }
});

// 695f920, edd7ef6. A renderer may be replaced while the trusted event's
// binding acknowledgement is in flight. Never count another context or token.
test('keyboard acknowledgement remains scoped through finalization and document loss', async ()=>{
  const {keyTarget}=await import('./native-key-target.mjs');
  for (const timing of ['before','during','missing']) for (const validToken of flags)
    for (const sameWorld of flags) for (const lost of flags) {
      const page=new EventEmitter();
      const executionContextId=11;
      let name,token;
      const ack=()=>page.emit('cdpEvent',{method:'Runtime.bindingCalled',params:{
        name,executionContextId:sameWorld?executionContextId:12,payload:validToken?token:'stale'}});
      page.frameContexts=new Map([['main',executionContextId]]);
      page.enableRuntimeEvents=async()=>{};
      page.send=async (method,params)=>{
        if(method==='Runtime.addBinding') name=params.name;
        if(method==='DOM.resolveNode') return {object:{objectId:'test'}};
        if(method==='Runtime.callFunctionOn') return {result:{value:{code:null}}};
      };
      page.evaluateIsolatedInFrame=async (_frame,expression)=>{
        if(expression.includes('.arm(')) {
          token=JSON.parse(expression.slice(expression.lastIndexOf(',')+1,-1));
          return {code:null};
        }
        if(timing==='during') ack();
        if(lost) throw new Error('Execution context was destroyed');
        return false;
      };
      const target=keyTarget(page,'main',5,'function(){}');
      await target.check();
      await target.focus('Enter');
      if(timing==='before') ack();
      assert.equal(await target.finish().catch(()=>false),timing!=='missing' && validToken && sameWorld,
        JSON.stringify({timing,validToken,sameWorld,lost}));
      assert.equal(page.listenerCount('cdpEvent'),0);
    }
});

test('locator reads agree with full observations and skip state reads for unrelated controls', async t=>{
  const {inspectDocument}=await import('./page-observation.mjs');
  const browser=await launchBrowser({headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext(), page=await context.newPage();
  await page.setContent('<main></main>');
  const run=await page.evaluate(`(() => {
    const inspect=${inspectDocument};
    const root=document.querySelector('main');
    let comparisons=0;
    for(const content of [' OK ','<span>OK</span>','<span inert>OK</span>','&nbsp;', 'A'.repeat(161)]) {
      for(const attrs of ['','aria-label="A"','aria-labelledby="ref"','disabled','aria-hidden="true"','role="link"','contenteditable="true"']) {
        for(const label of ['','<label for="x">Outer</label>']){
          root.innerHTML='<span id="ref">Ref</span>'+label+'<button id="x" aria-pressed="true" '+attrs+'>'+content+'</button><button>OK</button>';
          const all=inspect().summary.details;
          for(const name of new Set(['OK','button','missing',...all.map(el=>el.name)])){
            for(const role of ['button','link']){
              const wanted=all.filter(el=>el.name===name && el.role===role);
              const {match,details}=inspect({locator:{role,name}}).summary;
              if(match.count!==wanted.length || JSON.stringify(details)!==JSON.stringify(wanted.length===1?wanted:[]))
                return {content,attrs,label,role,name,match,wanted,details};
              comparisons++;
            }
          }
        }
      }
    }
    root.innerHTML='<button>Other</button>'.repeat(100)+'<button aria-pressed="true">Find</button>';
    let reads=0,boxes=0;
    const rects=Element.prototype.getClientRects;
    Element.prototype.getClientRects=function(){boxes++;return rects.call(this);};
    const get=Element.prototype.getAttribute;
    Element.prototype.getAttribute=function(key) { if(key==='aria-pressed') reads++; return get.call(this,key); };
    const {details}=inspect({locator:{role:'button',name:'Find'}}).summary;
    return {reads,boxes,comparisons,pressed:details[0].pressed};
  })()`);
  assert.ok(run.comparisons>=420,JSON.stringify(run));
  assert.equal(run.pressed,true);
  assert.equal(run.reads,1);
  assert.equal(run.boxes,1);
});

test('legacy page handles lose only read-only fields and invalid task names fail before allocation',async()=>{
  const {checkAgentRequest}=await import('./contract-validation.mjs');
  const {BrowserService}=await import('./engine-service.mjs');
  const id='00000000-0000-4000-8000-000000000001';
  const handle={workspaceId:id,pageId:id};
  const extra={documentId:id,controlGeneration:id,mode:'agent',pages:[],title:'test',readyForAgent:true};
  const entries=Object.entries(extra);
  for(let bits=0;bits<1<<entries.length;bits++) {
    const request={...handle,...Object.fromEntries(entries.filter((_,i)=>bits&(1<<i)))};
    assert.deepEqual(checkAgentRequest('observe',request),handle);
    assert.throws(()=>checkAgentRequest('observe',{...request,unrelated:true}),{code:'invalid_params'});
  }
  for(const name of [null,undefined,{},false,0,'',' ','\n\t','　'])
    await assert.rejects(BrowserService.prototype.create.call({}, {name},'owner'),{code:'task_name_required'});
});

test('dialog acceptance, payload type and delivery stay bound to the live session', async()=>{
  const {NativeDialogController}=await import('./native-browser-features.mjs');
  for(const type of ['prompt','alert','confirm','beforeunload']) for(const accept of [true,false,0,1])
    for(const promptText of [undefined,'ok','x'.repeat(2049)]) {
      const events=new EventEmitter(), dialogs=[], writes=[];
      const page={sessionId:'live',async send(method,params){
        if(method==='Page.enable') for(const sessionId of ['stale','live'])
          events.emit('Page.javascriptDialogOpening',{type,message:'x'.repeat(2048)},{sessionId});
        if(method==='Page.handleJavaScriptDialog') writes.push(params);
      }};
      events.send=page.send;
      const detach=await new NativeDialogController(events).attach(page,dialog=>dialogs.push(dialog));
      assert.equal(dialogs.length,1);
      assert.equal(dialogs[0].message.length,1024);
      const valid=typeof accept==='boolean' && (promptText===undefined || (type==='prompt' && accept && promptText.length<=2048));
      const result=dialogs[0].handle({accept,promptText});
      if(valid) assert.equal((await result).accepted,accept);
      else await assert.rejects(result,{code:'invalid_params'});
      assert.equal(writes.length,Number(valid));
      await detach();
      assert.equal(events.listenerCount('Page.javascriptDialogOpening'),0);
    }
});

test('strict documents preserve site CSP and body while downloads and redirects stream', async () => {
  const conn = new EventEmitter(), calls = [];
  const body = Buffer.from('<b>示例</b>').toString('base64');
  conn.send = async (method, params) => {
    calls.push({method, params});
    return {body, base64Encoded:true, cookies:[]};
  };
  const page = {sessionId:'active', async send() {}};
  const release = await installNativeNetworkPolicy(conn, page, {origins:new Set([origin]), resourceOrigins:new Set([asset])});
  try {
    for (const [status, type, disposition, active] of [
      [200, 'text/html; charset=utf-8', 'inline', true], [403, 'text/html', '', true],
      [200, 'text/html', 'attachment', false], [200, 'application/pdf', '', false],
      [302, 'text/html', '', false], [204, '', '', false],
    ]) {
      calls.length = 0;
      const policy = {name:'Content-Security-Policy', value:"script-src 'self'"};
      conn.emit('Fetch.requestPaused', {requestId:'id', resourceType:'Document', request:{url:origin, method:'GET'},
        responseStatusCode:status, responseHeaders:[policy, {name:'Content-Type', value:type},
          {name:'Content-Disposition', value:disposition}, {name:'Content-Encoding', value:'gzip'},
          {name:'Content-Length', value:'42'}, ...(status === 302 ? [{name:'Location', value:'/next'}] : [])]}, page);
      await new Promise(resolve => setImmediate(resolve));
      if (!active) {
        assert.deepEqual(calls.map(c => c.method), ['Fetch.continueResponse']);
        continue;
      }
      assert.deepEqual(calls.map(c => c.method), ['Fetch.getResponseBody', 'Fetch.fulfillRequest']);
      const {responseHeaders, responseCode, body:delivered} = calls[1].params;
      assert.equal(delivered, body);
      assert.equal(responseCode, status);
      assert.deepEqual(responseHeaders[0], policy);
      assert.ok(!responseHeaders.some(h => /Content-(Encoding|Length)/i.test(h.name)));
      const extra = responseHeaders.at(-1).value;
      assert.match(extra, /worker-src 'none'/);
      assert.ok(extra.includes(origin.replace(/^http/, 'ws')));
      assert.ok(!extra.includes(asset.replace(/^http/, 'ws')));
    }
  } finally { await release(); }
});

test('strict Fetch policies release on page close, early close and failed setup', async () => {
  const connection = new EventEmitter();
  for (const reason of ['close', 'early', 'failure', 'keep']) {
    const recordPage = new EventEmitter();
    const page = {sessionId:reason, async send(method) {
      if (method !== 'Fetch.enable') return;
      if (reason === 'early') recordPage.emit('close');
      if (reason === 'failure') throw new Error('enable failed');
    }};
    const install = async () => installNativeNetworkPolicy(connection, page, {recordPage});
    if (reason === 'failure') await assert.rejects(install(), /enable failed/);
    else {
      const release = await install();
      if (reason === 'close') recordPage.emit('close');
      if (reason === 'keep') await release();
      assert.equal(connection.listenerCount('Fetch.requestPaused'), 0, reason);
      await release();
    }
    assert.equal(recordPage.listenerCount('close'), 0, reason);
    assert.equal(connection.listenerCount('Fetch.requestPaused'), 0, reason);
  }
});
