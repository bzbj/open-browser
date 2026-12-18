import { allowFixtureLoopback } from './benchmarks/loopback-fixture.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import {launchBrowser} from './control.mjs';
import {BrowserService} from './engine-service.mjs';

async function site(t,html) {
  const server=createServer((req,res)=>res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(html(req.url)));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return 'http://127.0.0.1:'+server.address().port;
}
async function setup(t,origin,allowedOrigins=[origin]) {
  const browser=await launchBrowser(),engine=new BrowserService(browser);
  t.after(async()=>{await engine.shutdown();await browser.close();});
  const call=(method,params,actor='owner')=>engine.call(method,params,'owner',actor);
  const {workspaceId}=await call('createWorkspace',{name:'测试任务',allowedOrigins});
  if (allowedOrigins.length > 1) await allowFixtureLoopback(engine.workspaces.get(workspaceId).context,origin);
  const handle=await call('open',{workspaceId,url:origin});
  const ws=engine.workspaces.get(workspaceId),page=ws.pages.get(handle.pageId).page;
  const observe=(options={},actor='owner',readOnly=false)=>call(readOnly?'observeReadOnly':'observe',{...handle,...options},actor);
  const act=async(view,action,actor='owner')=>{
    const operationId=randomUUID();
    const params={...handle,controlGeneration:view.controlGeneration,documentId:view.documentId,operationId,actions:[action]};
    await call('act',params,actor);await ws.tail;return call('getOperation',params,actor);
  };
  return {workspaceId,call,ws,handle,page,act,observe,store:engine.store};
}

test('canvas revisions track actual content when a site omits or reuses its version', async t => {
  const origin=await site(t,()=>'<canvas></canvas>');
  const {page,handle,call}=await setup(t,origin);
  await page.evaluate(()=>{window.__openBrowserCanvasSnapshot=()=>({
    snapshotVersion:window.tag, nodes:[{id:'current',label:window.label}],edges:[],messages:[],attachments:[]
  });});
  const read=async label=>{
    await page.evaluate(value=>{window.label=value;},label);
    return (await call('canvasSnapshot',handle)).snapshotVersion;
  };
  for(const tag of [null,'fixed']) {
    await page.evaluate(value=>{window.tag=value;},tag);
    const first=await read('before');
    assert.equal(typeof first, 'string');
    assert.equal(await read('before'),first);
    assert.notEqual(await read('after'),first);
  }
});

test('observation cursors bind identity, role, page document and control while redacting split credentials',async t=>{
  const secret='MASKLEFT-MASKRIGHT';
  const origin=await site(t,()=>'<p>'+'a'.repeat(7992)+secret+'z'.repeat(20)+'</p><button style="position:fixed;top:2px;left:2px">Inside</button><button style="position:fixed;top:500px">Outside</button>');
  const {workspaceId,call,handle,page,observe}=await setup(t,origin);
  await call('setCredential',{workspaceId,origin,credentialRef:'bound',value:secret});
  const preview = await call('previewPage', handle);
  assert.doesNotMatch(preview.text, /MASK/);
  assert.match(preview.text, /\[redacted\]$/);
  for(const ro of [false,true]) {
    const actor=ro?'reader':'owner',first=await observe({limit:1},actor,ro);
    assert.ok(first.truncated && first.nextCursor);
    await assert.rejects(observe({cursor:first.nextCursor},'different',ro),{code:'stale_cursor'});
    await assert.rejects(observe({cursor:first.nextCursor},actor,!ro),{code:'stale_cursor'});
    const second=await observe({cursor:first.nextCursor},actor,ro);
    assert.deepEqual([...first.elements,...second.elements].map(e=>e.name),['Inside','Outside']);
    assert.ok(!(first.text+second.text).includes('MASK'));
    assert.match(first.text,/\[redacted\]$/);
    assert.match(second.text,/^\[redacted\]/);
    assert.equal(second.truncated,false);
    if(ro) assert.ok(!second.elements[0].ref);
  }
  assert.deepEqual((await observe({region:{x:1,y:1,width:30,height:15}})).elements.map(e=>e.name),['Inside']);
  assert.deepEqual((await observe({name:'OUTSIDE'})).elements.map(e=>e.name),['Outside']);
  await page.locator('p').evaluate(el => el.textContent = 'password=synthetic-secret');
  for (const result of [await observe(), await observe({},'reader',true), await call('previewPage',handle)]) {
    assert.doesNotMatch(result.text, /synthetic-secret/);
    assert.match(result.text, /password=\[redacted\]/);
  }
  let first=await observe({limit:1});
  const freshObservation = await observe();
  assert.match(freshObservation.observationId,/^[0-9a-f-]{36}$/);
  assert.notEqual(freshObservation.observationId,first.observationId);
  await page.reload();
  await assert.rejects(observe({cursor:first.nextCursor}),{code:'stale_cursor'});
  first=await observe({limit:1});
  await call('takeControl',handle);await call('returnToAgent',{workspaceId});
  await assert.rejects(observe({cursor:first.nextCursor}),{code:'stale_cursor'});
});

test('same-process private and hidden frame owners are excluded before binding controls', async t=>{
  const origin=await site(t,url=>url==='/' ?
    '<iframe src="/public"></iframe><iframe data-open-browser-private src="/private"></iframe><iframe hidden src="/hidden"></iframe>' :
    '<button>'+url.slice(1)+'</button>');
  const {observe,page}=await setup(t,origin);
  await page.waitForLoadState('load');
  for (const readOnly of [false,true]) {
    const view=await observe({frameControls:true},'owner',readOnly);
    assert.deepEqual(view.frames.map(f=>f.elements[0].name),['public']);
  }
});

test('a frame observation keeps same-process Enter bound to the observed child', async t=>{
  const origin=await site(t,url=>url==='/child'
    ? '<button onclick="this.textContent=event.isTrusted?&quot;Pressed&quot;:&quot;Unexpected&quot;">Child</button>'
    : '<button>Main</button><iframe src="/child"></iframe>');
  const {observe,act,page}=await setup(t,origin);
  await page.waitForLoadState('load');
  const options={frameControls:true};
  const view=await observe(options);
  const child=view.frames[0].elements.find(e=>e.name==='Child');
  const receipt=await act(view,{kind:'press',ref:child.ref,key:'Enter'});
  assert.equal(receipt.state,'completed',JSON.stringify(receipt));
  const after=await observe(options);
  assert.equal(after.frames[0].elements[0].name,'Pressed');
  assert.equal(after.elements[0].name,'Main');
});

test('authorized cross-origin references respect private, sandbox, read-only, credential scope, navigation and handoff',async t=>{
  const child=(await site(t,()=>'<input type="password" aria-label="Child PIN"><button>Child action</button>')).replace('127.0.0.1','localhost');
  const denied=await site(t,()=>'<button>Unapproved target</button>');
  const parent=await site(t,()=>`<iframe id=child src="${child}"></iframe><iframe src="${denied}"></iframe><iframe sandbox src="${child}/opaque"></iframe>
    <div data-open-browser-private><iframe src="${child}/private"></iframe><x-private></x-private></div>
    <x-open></x-open><x-closed></x-closed><script>
    document.querySelector('x-private').attachShadow({mode:'open'}).innerHTML='<button>Private shadow</button>';
    document.querySelector('x-closed').attachShadow({mode:'closed'}).innerHTML='<button>Closed shadow</button>';
    document.querySelector('x-open').attachShadow({mode:'open'}).innerHTML='<button>Open shadow</button>';</script>`);
  const {workspaceId,call,handle,page,observe,act}=await setup(t,parent,[parent,child]);
  await page.waitForLoadState('load');
  const options={frameControls:true};
  const read=await observe(options,'reader',true);
  assert.equal(read.frames.length,1);assert.ok(read.frames[0].elements.every(el=>!el.ref));
  let view=await observe(options);
  assert.doesNotMatch(JSON.stringify(view),/Unapproved target|Private shadow|Closed shadow/);
  assert.deepEqual(view.elements.map(el=>el.name),['Open shadow']);
  assert.equal(view.frames.length,1);
  let field=view.frames[0].elements[0].ref;
  const fill={kind:'fillCredential',ref:field,credentialRef:'pin'};
  await call('setCredential',{workspaceId,origin:parent,credentialRef:'pin',value:'parent-only'});
  assert.equal((await act(view,fill)).error,'credential_required');
  const pending=(await call('getWorkspace',{workspaceId})).activity.credentialRequest;
  assert.equal(pending.origin,child);
  await call('resolveCredential',{...pending,workspaceId,value:'child-only'});
  assert.equal((await act(view,fill)).state,'completed');
  const frame=page.frames().find(f=>f.url()===child+'/');
  assert.equal(await frame.locator('input').inputValue(),'child-only');
  assert.equal((await act(view,{kind:'fill',ref:field,value:'forbidden'})).error,'credential_ref_required');
  assert.equal((await act(view,fill,'different')).error,'stale_ref');
  await page.locator('#child').evaluate(el=>el.setAttribute('data-open-browser-private',''));
  assert.equal((await act(view,fill)).error,'stale_ref');
  await page.locator('#child').evaluate(el=>el.removeAttribute('data-open-browser-private'));
  await frame.goto(child+'/reload');
  assert.equal((await act(view,fill)).error,'stale_ref');
  view=await observe(options);field=view.frames[0].elements[0].ref;
  await assert.rejects(call('captureVisual',{...handle,ref:field}),{code:'stale_ref'});
  await call('takeControl',handle);await call('returnToAgent',{workspaceId});
  await assert.rejects(act(view,{kind:'click',ref:field}),{code:'stale_control'});
});

test('fresh observations retain live references across pagination, filtering and DOM property changes', async t => {
  const buttons = Array.from({length:180}, (_, i) => '<button>Choice ' + i + '</button>').join('');
  const origin = await site(t, () => '<input type="checkbox" aria-label="Toggle"><x-panel></x-panel>' +
    buttons + '<script>document.querySelector("x-panel").attachShadow({mode:"open"}).innerHTML="<span>Initial</span>"</script>');
  const {page, observe, act} = await setup(t, origin);
  const before = await observe();
  assert.equal(before.elements.length, 180);
  const tail = await observe({cursor:before.nextCursor});
  assert.deepEqual(tail.elements.map(item => item.name), ['Choice 179']);
  const first = await observe();
  const toggle = first.elements.find(item => item.name === 'Toggle');
  assert.ok(toggle);
  await observe({name:'Choice 179'});
  const full = await observe();
  const liveToggle = full.elements.find(item => item.name === 'Toggle');
  assert.equal((await act(full, {kind:'setChecked', ref:liveToggle.ref, checked:true})).state, 'completed');
  const checked = await observe();
  assert.equal(checked.elements[0].checked, true);
  await page.evaluate(() => {
    document.querySelector('input').checked = false;
    document.querySelector('x-panel').shadowRoot.firstChild.textContent = 'Updated';
  });
  const updated = await observe();
  assert.equal(updated.elements[0].checked, false);
  assert.equal(updated.elements[0].ref, checked.elements[0].ref);
  assert.match(updated.text, /Updated/);
  assert.doesNotMatch(updated.text, /Initial/);
  await page.evaluate(() => {
    const stylesheet = new CSSStyleSheet();
    stylesheet.replaceSync('input { display: none }');
    document.adoptedStyleSheets = [stylesheet];
  });
  assert.ok(!(await observe()).elements.some(item => item.name === 'Toggle'));
});

test('combobox choices honor private option and group markers even on large lists', async t => {
  const options = Array.from({length:80}, (_, i) => '<option value="' + i + '">Public ' + i + '</option>').join('');
  const origin = await site(t, () => '<select aria-label="Choose">' +
    '<option data-open-browser-private value="internal">Internal</option>' +
    '<optgroup aria-hidden="true"><option>Hidden</option></optgroup>' + options + '</select>');
  const {observe} = await setup(t, origin);
  const result = await observe();
  assert.deepEqual(result.elements[0].options, Array.from({length:64}, (_, i) => ({label:'Public ' + i, value:String(i)})));
  assert.doesNotMatch(JSON.stringify(result), /Hidden|Internal|internal/);
});

test('act with observeBefore compares the requested cursor page even when a second observation is queued', async t => {
  const origin = await site(t, () => '<button>Alpha</button><button>Beta</button>');
  const {handle, call, observe} = await setup(t, origin);
  const first = await observe({limit:1});
  const [result] = await Promise.all([
    call('act', {observeBefore:true,...handle, cursor:first.nextCursor, operationId:randomUUID(), waitMs:3000,
      actions:[{kind:'wait', element:{role:'button', name:'Beta'}}], observeAfter:'delta'}),
    observe({name:'Alpha'}),
  ]);
  assert.deepEqual(result.observation.elements.map(item => item.name), ['Beta']);
  assert.equal(result.receipt.state, 'completed');
  assert.deepEqual(result.receipt.delta, {textChanged:false, added:[], removed:[]});
});

test('setChecked activates once per change and never reports a cancelled click as success', async t => {
  const origin = await site(t, () => `<label><input type="checkbox">Notify</label>
    <button role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">Switch</button>
    <input type="radio" aria-label="Choice">
    <input type="checkbox" aria-label="Mixed" id="mixed">
    <input type="checkbox" aria-label="Disabled" id="disabled">
    <input type="checkbox" aria-label="Veto" onclick="event.preventDefault()">
    <script>
      document.querySelector('#mixed').indeterminate = true;
      window.events = [];
      for (const type of ['click','input','change'])
        document.querySelector('input').addEventListener(type, e => events.push([type, e.isTrusted]));
    </script>`);
  const {page, observe, act} = await setup(t, origin);
  const set = async (name, checked) => {
    const view = await observe();
    const ref = view.elements.find(el => el.name === name).ref;
    return act(view, {kind:'setChecked', ref, checked});
  };
  for (const checked of [true, true, false, false]) {
    assert.equal((await set('Notify', checked)).state, 'completed');
    assert.equal(await page.evaluate(() => document.querySelector('input').checked), checked);
  }
  const cycle = [['click',true], ['input',true], ['change',true]];
  assert.deepEqual(await page.evaluate(() => window.events), [...cycle, ...cycle]);
  assert.equal((await set('Switch', true)).state, 'completed');
  assert.equal(await page.evaluate(() => document.querySelector('button').getAttribute('aria-checked')), 'true');
  for (const checked of [true, false]) {
    assert.equal((await set('Choice', checked)).state, 'completed');
    assert.equal(await page.evaluate(() => document.querySelector('input[type=radio]').checked), checked);
  }
  assert.equal((await set('Mixed', false)).state, 'completed');
  assert.equal((await observe()).elements.find(el => el.name === 'Mixed').checked, false);
  const beforeDisable = await observe();
  const ref = beforeDisable.elements.find(el => el.name === 'Disabled').ref;
  await page.evaluate(() => { document.querySelector('#disabled').disabled = true; });
  assert.equal((await act(beforeDisable, {kind:'setChecked', ref, checked:true})).error, 'target_not_actionable');
  assert.equal(await page.evaluate(() => document.querySelector(':disabled').checked), false);
  assert.equal((await set('Veto', true)).state, 'outcome_unknown');
});

test('navigation waits persist the commit type and cannot reuse a previous commit', async t => {
  const origin = await site(t, () => `<button onclick="history.pushState({},'', '/spa')">Route</button>
    <button onclick="location.assign('/next')">Navigate</button>`);
  const {call, ws, handle, observe, store, page} = await setup(t, origin);
  const wait = {kind:'wait', navigation:'commit', timeoutMs:1500};
  for (const [name, expected] of [['Route','same_document'], ['Route','not_committed'], ['Navigate','document_committed']]) {
    // A late initial commit can invalidate the first read. Only refresh
    // before the first click, on the same fixture page and expected URL.
    const view = await observe().catch(error => {
      if (error.code !== 'stale_observation' || expected !== 'same_document' ||
          ws.pages.get(handle.pageId)?.page !== page || page.url() !== origin + '/') throw error;
      return observe();
    });
    const actions = [{kind:'click', ref:view.elements.find(el => el.name === name).ref}, wait];
    if (expected === 'not_committed') actions.push({...wait, timeoutMs:150});
    const params = {...handle, documentId:view.documentId, controlGeneration:view.controlGeneration, operationId:randomUUID()};
    await call('act', {...params, actions});
    await ws.tail;
    const receipt = await call('getOperation', params);
    assert.equal(receipt.navigation, expected);
    assert.equal(receipt.completedSteps, 2);
    assert.equal(receipt.error, expected === 'not_committed' ? 'wait_timeout' : undefined);
    assert.equal(store.get(ws.owner, ws.id, params.operationId).receipt.navigation, expected);
  }
});

test('managed new tabs respect click cancellation, changed URLs and hidden links', async t => {
  const requests = [];
  const origin = await site(t, url => {
    if (url.startsWith('/child')) requests.push(url);
    return `<a href="/child-wrong" target="_blank" onclick="event.preventDefault();this.textContent='Stopped'">Cancel</a>
      <a href="/child-before" target="_blank" onclick="this.href='/child-after'"><span>Change</span></a>
      <a href="/child-hidden" target="_blank">Hidden</a>`;
  });
  const {act, page, observe, ws} = await setup(t, origin);
  const view = await observe();
  const click = name => act(view, {kind:'click', ref:view.elements.find(e => e.name === name).ref});
  assert.equal((await click('Cancel')).state, 'completed');
  assert.equal(await page.evaluate(() => document.querySelector('a').textContent), 'Stopped');
  assert.equal(ws.pages.size, 1);
  ws.singleTab = true;
  assert.equal((await click('Change')).error, 'single_tab_scope');
  ws.singleTab = false;
  await page.evaluate(() => { document.querySelector('a:last-of-type').hidden = true; });
  assert.equal((await click('Hidden')).error, 'target_not_actionable');
  const changed = await click('Change');
  assert.equal(changed.openedPageIds?.length, 1);
  assert.equal(ws.pages.size, 2);
  assert.deepEqual(requests, ['/child-after']);
});

test('actions wait for a busy form and semantic drag crosses intermediate controls', async t => {
  const origin = await site(t, () => `<form onsubmit="return false">
    <button type="button" onclick="this.form.ariaBusy='true';setTimeout(()=>this.form.ariaBusy='false',350)">Prepare</button>
    <button type="button" onclick="this.textContent=this.form.ariaBusy==='false'?'Saved':'Early'">Save</button></form>
    <button style="position:absolute;top:120px;left:20px">Start</button>
    <button style="position:absolute;top:120px;left:340px">Finish</button>
    <script>window.passed=false;window.up=false;
      document.onpointermove=e=>{if(e.buttons===1 && e.clientX>140 && e.clientX<240) window.passed=true};
      document.onpointerup=e=>{if(e.target.textContent==='Finish') window.up=true};
    </script>`);
  const {call, ws, handle, observe, page, act} = await setup(t, origin);
  const view = await observe();
  const ref = name => view.elements.find(el => el.name === name).ref;
  const params = {...handle, documentId:view.documentId, controlGeneration:view.controlGeneration, operationId:randomUUID()};
  await call('act', {...params, actions:['Prepare','Save'].map(name=>({kind:'click',ref:ref(name)}))});
  await ws.tail;
  assert.equal((await call('getOperation', params)).state, 'completed');
  assert.equal(await page.evaluate(()=>document.querySelectorAll('button')[1].textContent), 'Saved');
  assert.equal((await act(view, {kind:'drag',ref:ref('Start'),toRef:ref('Finish')})).state, 'completed');
  assert.deepEqual(await page.evaluate(()=>[window.passed,window.up]), [true,true]);
});

test('clicks use frame-local hit tests and respect covers over the frame', async t => {
  const content = '<button style="width:100px;height:30px" onclick="if(event.isTrusted)this.textContent=\'Done\'">Save</button>' +
    '<div style="position:absolute;left:150px;top:85px;width:100px;height:40px">Aside</div>';
  const remote = (await site(t,()=>content)).replace('127.0.0.1','localhost');
  const parent = await site(t,url=>url==='/child' ? content :
    '<div role="dialog" aria-modal="true"><iframe style="position:absolute;left:140px;top:80px;border:0;width:420px;height:260px" src="/child"></iframe></div>');
  const {page,observe,act} = await setup(t,parent,[parent,remote]);
  for (const src of [parent+'/child',remote+'/child']) {
    await page.evaluate(src=>new Promise(resolve=>{
      const frame=document.querySelector('iframe');
      frame.onload=()=>resolve(true);
      frame.src=src;
    }),src);
    const snapshot=()=>observe({frameControls:true});
    const view=await snapshot();
    assert.equal(view.frames?.length,1,src);
    const button=view.frames[0].elements.find(e=>e.name==='Save');
    assert.ok(button?.ref);
    await page.evaluate(()=>{
      const cover=document.createElement('div');
      cover.id='cover';
      cover.style='position:fixed;inset:0;z-index:10;background:white';
      cover.onclick=()=>window.coverClicked=true;
      document.body.append(cover);
    });
    const blocked=await act(view,{kind:'click',ref:button.ref});
    assert.equal(blocked.error,'target_obscured');
    assert.equal(await page.evaluate(()=>{document.querySelector('#cover').remove();return !!window.coverClicked;}),false);
    const fresh=await snapshot();
    const result=await act(fresh,{kind:'click',ref:fresh.frames[0].elements.find(e=>e.name==='Save').ref});
    assert.equal(result.state,'completed',JSON.stringify(result));
    assert.equal((await snapshot()).frames[0].elements[0].name,'Done');
  }
});

test('equal renderer node IDs in different processes keep the observed target',async t=>{
  const buttons=prefix=>Array.from({length:24},(_,i)=>
    '<button onclick="this.textContent+=event.isTrusted?&quot;!&quot;:&quot;?&quot;">'+prefix+i+'</button>').join('');
  const child=(await site(t,()=>buttons('Child'))).replace('127.0.0.1','localhost');
  const parent=await site(t,()=>buttons('Main')+'<iframe style="display:block;width:600px" src="'+child+'"></iframe>');
  const {observe,act,page,ws,handle}=await setup(t,parent,[parent,child]);
  await page.waitForLoadState('load');
  const snapshot=()=>observe({frameControls:true});
  const view=await snapshot();
  const tab=ws.pages.get(handle.pageId);
  const ids=new Set(tab.nativeFrameRefs.values());
  const target=view.elements.find(e=>ids.has(tab.nativeRefs.get(e.ref))) ?? view.elements[0];
  const result=await act(view,{kind:'click',ref:target.ref});
  assert.equal(result.state,'completed',JSON.stringify(result));
  const after=await snapshot();
  assert.ok(after.elements.some(e=>e.name===target.name+'!'),target.name);
  assert.deepEqual(after.frames[0].elements.map(e=>e.name),view.frames[0].elements.map(e=>e.name));
});
