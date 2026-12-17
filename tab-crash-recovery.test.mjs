import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

// This process owns the application and Chromium pipe. The test kills it
// without running app.close() or any JavaScript shutdown handler.
const childSource = `
import {startApplication} from './service.mjs';
import {OpenBrowserClient} from './sdk.mjs';
const app = await startApplication({mode:'chromium',headless:true});
const api = new OpenBrowserClient();
if (process.env.SETUP === '1') {
  const ctx = app.sharedContext, origin = process.env.TEST_ORIGIN;
  const neighbor = await ctx.newPage();
  await neighbor.goto(origin + '/login');
  const neighborTask = await api.workspace({method:'createWorkspace', params:{name:'Same URL neighbor'}});
  const neighborSession = await ctx.newCDPSession(neighbor);
  const neighborTarget = await neighborSession.send('Target.getTargetInfo');
  await neighborSession.detach();
  const neighborHandle = await app.hostCall('offerCurrentTab',{workspaceId:neighborTask.workspaceId,origin,
    targetId:neighborTarget.targetInfo.targetId,bindOnApproval:true});
  const tab = await ctx.newPage();
  await tab.goto(origin);
  const session = await ctx.newCDPSession(tab);
  const {targetInfo} = await session.send('Target.getTargetInfo');
  await session.detach();
  const {workspaceId} = await api.workspace({method:'createWorkspace', params:{name:'Crash recovery'}});
  const handle = await app.hostCall('offerCurrentTab',{workspaceId,origin,targetId:targetInfo.targetId,
    bindOnApproval:true});
  const observation = await api.workspace({method:'reattachPage', params:handle});
  process.send({handle,neighborHandle,neighborKey:await neighbor.evaluate(() => navigation.currentEntry.key),
    documentId:observation.documentId,generation:observation.controlGeneration,
    key:await tab.evaluate(() => navigation.currentEntry.key)});
} else {
  const tasks = await api.workspace({method:'getWorkspace'});
  const data = {};
  const neighbor = tasks.find(task => task.name === 'Same URL neighbor');
  if (neighbor) data.neighbor = await api.workspace({method:'reattachPage', params:{
    workspaceId:neighbor.workspaceId,pageId:neighbor.pages[0].pageId,
  }});
  const ws = tasks.find(task => task.name === 'Crash recovery');
  if (ws) {
    const page = ws.pages[0];
    const observation = await api.workspace({method:'reattachPage', params:{workspaceId:ws.workspaceId,pageId:page.pageId}});
    data.observation = observation;
    const saved = await api.act({observeBefore:true, workspaceId:ws.workspaceId,pageId:page.pageId, operationId:'after-restart',waitMs:3000,observeAfter:'full',
      actions:[{kind:'click',ref:observation.elements.find(el=>el.name==='Save').ref}]});
    data.state = saved.receipt.state;
    data.saved = (await api.workspace({method:'reattachPage', params:{workspaceId:ws.workspaceId,pageId:page.pageId}})).text;
    await api.workspace({method:'handOff', params:{workspaceId:ws.workspaceId}});
  }
  const pages = app.sharedContext.pages().filter(page=>page.url().startsWith(process.env.TEST_ORIGIN+'/'));
  process.send({tasks,...data,localTabs:pages.length,reused:!app.sharedContext.host.process});
}
process.on('message',async () => { api.close();await app.close();process.disconnect(); });
`;

test('SIGKILL restores both assigned same-URL tabs and excludes the one taken over by the user', {timeout:45000}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'ob-crash-'));
  const site = createServer((req,res) => {
    if (req.url === '/login') return res.writeHead(302,{location:'/', 'set-cookie':'qa=1; Max-Age=3600; HttpOnly; Path=/'}).end();
    const status = req.headers.cookie === 'qa=1' ? 'Signed in' : 'Signed out';
    res.writeHead(200,{'Content-Type':'text/html'}).end('<main>'+status+
      '</main><button onclick="this.textContent=&quot;Saved&quot;">Save</button><script>document.querySelector("main").append(" "+navigation.currentEntry.key)</script>');
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const done = once(child,'exit');
      child.kill('SIGKILL');
      await done;
    }
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  });
  const start = setup => new Promise((resolve,reject) => {
    child = spawn(process.execPath,['--input-type=module','-e',childSource],{
      cwd:new URL('.',import.meta.url),stdio:['ignore','ignore','pipe','ipc'],
      env:{...process.env,OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0',OPEN_BROWSER_STATE_DIR:dir,
        TEST_ORIGIN:'http://127.0.0.1:'+site.address().port,SETUP:setup?'1':'0'}});
    let log = '';
    child.stderr.on('data',chunk => {log+=chunk;});
    child.once('error',reject);
    child.once('exit',code => reject(Error('service exited '+code+' '+log)));
    child.once('message',resolve);
  });
  async function killService() {
    const done = once(child,'exit');
    child.kill('SIGKILL');
    assert.equal((await done)[1],'SIGKILL');
  }
  const before = await start(true);
  await killService();
  const after = await start(false);
  assert.equal(after.reused,true,'the persistent browser must survive a service-only crash');
  assert.equal(after.tasks.length,2,JSON.stringify({localTabs:after.localTabs,reused:after.reused}));
  assert.notEqual(before.key,before.neighborKey);
  assert.equal(after.neighbor.pageId,before.neighborHandle.pageId);
  assert.ok(after.neighbor.text.includes(before.neighborKey));
  assert.equal(after.observation.pageId,before.handle.pageId);
  assert.equal(after.observation.workspaceId,before.handle.workspaceId);
  assert.notEqual(after.observation.documentId,before.documentId);
  assert.notEqual(after.observation.controlGeneration,before.generation);
  assert.match(after.observation.text,/Signed in/);
  assert.equal(after.state,'completed');
  assert.match(after.saved,/Saved/);
  assert.ok(after.observation.text.includes(before.key),'same-URL tabs have distinct browser navigation entries');
  await killService();
  const human = await start(false);
  assert.equal(human.reused,true,'a second service restart must keep the same browser');
  assert.deepEqual(human.tasks.map(task => task.workspaceId),[before.neighborHandle.workspaceId]);
  assert.equal(human.neighbor.pageId,before.neighborHandle.pageId);
  assert.ok(human.neighbor.text.includes(before.neighborKey));
  const done = once(child,'exit');
  child.send('close');
  await done;
});
