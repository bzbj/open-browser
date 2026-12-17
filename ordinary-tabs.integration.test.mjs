import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('ordinary desktop tabs move once, preserve their document and support named manual assignment', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'ob-visible-'));
  process.env.OPEN_BROWSER_STATE_DIR = dir;
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
  const {startApplication} = await import('./service.mjs');
  const {OpenBrowserClient,localRequest} = await import('./sdk.mjs');
  const {socketPath,adminTokenPath} = await import('./paths.mjs');
  const site = createServer((req,res)=>res.writeHead(200,{'content-type':'text/html'}).end(
    '<title>Report</title><button onclick="this.textContent=123">Export</button>'));
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  const origin = 'http://127.0.0.1:'+site.address().port;
  let app, a, b;
  t.after(async()=>{
    a?.close(); b?.close(); await app?.close();
    site.closeAllConnections();site.close();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  app = await startApplication({mode:'chromium',headless:true});
  a = new OpenBrowserClient({agentName:'A'});
  const admin=(method,params)=>localRequest(socketPath,adminTokenPath,'/v1/admin',method,params);
  const {token,principalId}=await admin('pair',{name:'B'});
  const tokenPath=path.join(dir,'b.token');
  await writeFile(tokenPath,token,{mode:0o600});
  b = new OpenBrowserClient({tokenPath,agentName:'B'});
  const ctx=app.sharedContext;
  const tab=await ctx.newPage();
  await tab.goto(origin+'/private?token=never-show');
  const list=async api=>(await api.workspace({method:'listOrdinaryTabs'})).filter(t=>t.origin===origin);
  const [initial]=await list(a);
  assert.equal(initial.title,'Report');
  assert.doesNotMatch(JSON.stringify(initial),/private|never-show/);
  assert.equal((await list(b)).length,1);
  const work=async api=>(await api.workspace({method:'createWorkspace', params:{name:'Reports'}})).workspaceId;
  const wa=await work(a),wb=await work(b);
  await tab.goto(origin+'/other');
  await assert.rejects(a.workspace({method:'moveTabToWorkspace', params:{workspaceId:wa, tabId:initial.tabId}}),{code:'adoption_page_changed'});
  await tab.evaluate(()=>document.querySelector('button').textContent='Draft');
  const [one]=await list(a),[two]=await list(b);
  await admin('grant',{principalId,workspaceId:wa,permission:'read'});
  await assert.rejects(b.workspace({method:'moveTabToWorkspace', params:{workspaceId:wa, tabId:two.tabId}}),{code:'forbidden'});
  await assert.rejects(a.workspace({method:'moveTabToWorkspace', params:{workspaceId:wa, tabId:one.tabId}}),{code:'forbidden'});
  await admin('revoke',{principalId,workspaceId:wa});
  const results=await Promise.allSettled([a.workspace({method:'moveTabToWorkspace', params:{workspaceId:wa, tabId:one.tabId}}),b.workspace({method:'moveTabToWorkspace', params:{workspaceId:wb, tabId:two.tabId}})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const handle=results.find(r=>r.status==='fulfilled').value;
  const owner=handle.workspaceId===wa?a:b;
  assert.deepEqual(await list(a),[]);assert.deepEqual(await list(b),[]);
  const view=await owner.observe(handle);
  assert.equal(view.elements[0].name,'Draft');
  await owner.call('act',{...handle,controlGeneration:view.controlGeneration,documentId:view.documentId,
    operationId:'move',actions:[{kind:'click',ref:view.elements[0].ref}]});
  assert.equal((await owner.activity({method:'getOperation', params:{workspaceId:handle.workspaceId,operationId:'move',waitMs:3000}})).state,'completed');
  assert.equal((await owner.observe(handle)).text,'123');
  await owner.workspace({method:'finishWorkspace', params:{workspaceId:handle.workspaceId, keepPageIds:[handle.pageId], operationId:'done'}});
  assert.equal((await list(a)).length,1);
  const [loser,empty]=owner===a?[b,wb]:[a,wa];
  await assert.rejects(loser.workspace({method:'moveTabToWorkspace',params:{workspaceId:empty,tabId:one.tabId}}),{code:'adoption_page_changed'});
  await loser.workspace({method:'closeWorkspace',params:{workspaceId:empty}});
  await assert.rejects(app.hostCall('offerCurrentTab',{name:'Stale',targetId:'gone',origin,bindOnApproval:true}),
    {code:'adoption_page_changed'});
  assert.deepEqual(await a.workspace({method:'getWorkspace'}),[]);
  const worker=ctx.serviceWorkers()[0];
  await tab.bringToFront();
  const created=ctx.waitForEvent('page',{timeout:5000});
  await worker.evaluate(async()=>openTabMenu((await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]));
  const panel=await created;
  await panel.locator('#new-task-name').waitFor({state:'visible',timeout:4000});
  await panel.locator('#new-task-name').fill('   ');
  await panel.locator('#new-task button').click();
  assert.deepEqual(await a.workspace({method:'getWorkspace'}),[]);
  await panel.locator('#new-task-name').fill('  Monthly reports  ');
  await panel.locator('#new-task button').click();
  await panel.locator('#workspace').waitFor({state:'visible',timeout:5000});
  const named=(await a.workspace({method:'getWorkspace'})).filter(w=>w.name==='Monthly reports');
  assert.equal(named.length,1);
  assert.equal(named[0].pages.length,1);
  const groupForPage = () => worker.evaluate(async key => {
    const {tabId} = (await chrome.storage.session.get(key))[key];
    const {groupId} = await chrome.tabs.get(tabId);
    return {tabId, groupId, title:(await chrome.tabGroups.get(groupId)).title};
  }, 'page:'+named[0].workspaceId+':'+named[0].pages[0].pageId);
  const assigned = await groupForPage();
  assert.ok(assigned.groupId >= 0);
  assert.match(assigned.title,/Monthly reports$/);
  assert.equal((await a.observe({workspaceId:named[0].workspaceId,pageId:named[0].pages[0].pageId})).text,'123');
  assert.equal((await list(b)).length,0);
  await assert.rejects(admin('grant',{principalId,workspaceId:named[0].workspaceId,permission:'control'}),{code:'single_tab_scope'});
  const finish = async ({workspaceId,pageId},operationId) => a.workspace({method:'finishWorkspace',
    params:{workspaceId,keepPageIds:[pageId],operationId}});
  const groupId = () => worker.evaluate(async id=>(await chrome.tabs.get(id)).groupId,assigned.tabId);
  await finish(named[0].pages[0],'release-auto');
  assert.equal(await groupId(),-1);
  const manual = await worker.evaluate(async id=>{
    const {windowId}=await chrome.tabs.get(id);
    const groupId=await chrome.tabs.group({tabIds:id, createProperties:{windowId}});
    await chrome.tabGroups.update(groupId,{title:'Personal'});
    return groupId;
  },assigned.tabId);
  const adopted=await a.workspace({method:'moveTabToWorkspace',params:{
    workspaceId:await work(a),tabId:(await list(a))[0].tabId}});
  assert.equal(await groupId(),manual);
  await finish(adopted,'release-manual');
  assert.equal(await groupId(),manual);
  assert.equal(await worker.evaluate(async id=>(await chrome.tabGroups.get(id)).title,manual),'Personal');
  await worker.evaluate(async id=>{
    await chrome.tabs.ungroup(id);
    await chrome.tabs.update(id,{pinned:true});
  },assigned.tabId);
  const pinned=await a.workspace({method:'moveTabToWorkspace',params:{
    workspaceId:await work(a),tabId:(await list(a))[0].tabId}});
  assert.equal(await groupId(),-1);
  assert.equal(await worker.evaluate(async id=>(await chrome.tabs.get(id)).pinned,assigned.tabId),true);
  await finish(pinned,'release-pinned');
});
