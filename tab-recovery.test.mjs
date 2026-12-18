import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { restoreApprovedTabs } from './tab-recovery.mjs';

test('restoreApprovedTabs bounds identify timeout, wakes deferred match, and restores active tab', async () => {
  const origin = 'https://app.example.test';
  const targetKey = '11111111-2222-3333-4444-555555555555';
  const activeKey = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const targetHash = createHash('sha256').update(targetKey).digest('hex');
  const activations = [];
  const timeoutValues = [];
  const woken = new Set();

  function makePage({ targetId, url, key, visible = false, deferred = false, visibilityReady = false }) {
    const page = {
      nativePage: {
        targetId,
        async send(method, _params, options = {}) {
          if (options.timeoutMs !== undefined) timeoutValues.push(options.timeoutMs);
          const visibilityProbe = visibilityReady && (
            method === 'Page.getFrameTree' || method === 'Page.createIsolatedWorld' ||
            (method === 'Runtime.evaluate' && String(_params?.expression || '').includes('document.visibilityState') &&
              !String(_params?.expression || '').includes('window.navigation')));
          if (deferred && !woken.has(targetId) && !(visibilityReady && visibilityProbe)) {
            throw Object.assign(new Error(`CDP ${method} timed out after ${options.timeoutMs}ms`), { code: 'cdp_timeout' });
          }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-' + targetId } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
          if (method === 'Runtime.evaluate') {
            const expression = String(_params?.expression || '');
            if (expression.includes('document.visibilityState') && !expression.includes('window.navigation'))
              return { result: { value: visible } };
            return { result: { value: expression.includes('visible')
              ? { key, visible } : key } };
          }
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId, url } };
          return {};
        },
      },
      url: () => url,
      context: () => sharedContext,
      async bringToFront() { activations.push(targetId); woken.add(targetId); },
    };
    page._key = key;
    page._visible = visible;
    page._deferred = deferred;
    return page;
  }

  const sharedContext = {
    host: {
      connection: {
        async send(method, params) {
          if (method === 'Target.activateTarget') {
            activations.push(params.targetId);
            woken.add(params.targetId);
          }
          return {};
        },
      },
    },
    pages: () => [deferredOther, deferredMatch, activeTab],
  };

  const deferredOther = makePage({ targetId: 't-other', url: origin + '/other', key: '99999999-8888-7777-6666-555555555555', deferred: true });
  const deferredMatch = makePage({ targetId: 't-match', url: origin + '/resume', key: targetKey, deferred: true });
  const activeTab = makePage({ targetId: 't-active', url: origin + '/active', key: activeKey, visible: true, deferred: true, visibilityReady: true });

  const adopted = [];
  const consumed = [];
  const workspaces = new Map();
  const selected = [];
  const engine = {
    sharedContext,
    async selectTab(page, timeoutMs) {
      assert.equal(timeoutMs, 1500);
      selected.push(page.nativePage.targetId);
      woken.add(page.nativePage.targetId);
    },
    workspaces,
    async create(_meta, _owner, id) { workspaces.set(id, { id, offer: null }); },
    async call(method, params) {
      if (method === 'offerCurrentTab') {
        const ws = workspaces.get(params.workspaceId);
        ws.offer = { targetId: params.targetId };
        return { adoptionToken: 'tok-1' };
      }
      if (method === 'closeWorkspace') workspaces.delete(params.workspaceId);
    },
  };
  const registry = {
    hasDelegates: () => false,
    db: {
      prepare(sql) {
        if (sql.startsWith('SELECT')) {
          return { all: () => [{ task: 'ws-1', page: 'page-1', origin, entry: targetHash, expires: Date.now() + 60_000, name: 'Resume', owner: 'local', agentName: 'Agent' }] };
        }
        return { run: id => { if (sql.includes('WHERE task=?')) consumed.push(id); } };
      },
    },
    async call(_engine, owner, tool, {method,params}) {
      assert.equal(tool,'workspace');
      adopted.push({ owner, method, params, restoredPageId: workspaces.get(params.workspaceId)?.offer?.restoredPageId });
    },
  };

  await restoreApprovedTabs(engine, registry);

  assert.ok(timeoutValues.length > 0 && timeoutValues.every(ms => ms <= 2500));
  assert.deepEqual(consumed, []);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].method, 'adoptCurrentTab');
  assert.equal(adopted[0].restoredPageId, 'page-1');
  assert.deepEqual(activations, [], 'desktop recovery must not raise the browser window');
  assert.equal(selected.at(-1), 't-active', 'originally visible foreground tab must be restored');
  // An initializing renderer may have no history entry during the first probe.
  const send=deferredMatch.nativePage.send.bind(deferredMatch.nativePage);
  let cold=true;
  deferredMatch.nativePage.send=async (method,...args)=>{
    if(method==='Runtime.evaluate' && cold){cold=false;return {result:{value:null}};}
    return send(method,...args);
  };
  workspaces.clear();
  delete engine.selectTab; // Also exercise the CDP-only fallback.
  await restoreApprovedTabs(engine,registry);
  assert.equal(adopted.length,2);
  assert.deepEqual(activations,[]);
  assert.deepEqual(consumed,[]);

  // Chromium may publish restored targets after the initial tab enumeration.
  workspaces.clear();
  let scans=0;
  sharedContext.pages=()=>++scans===1 ? [] : [deferredOther,deferredMatch];
  await restoreApprovedTabs(engine,registry);
  assert.equal(adopted.length,3);
  assert.equal(adopted[2].restoredPageId,'page-1');
  assert.deepEqual(activations,[]);
  assert.deepEqual(consumed,[]);

  // Restored pages can arrive before their native group. A replaced entry
  // is eligible for human recovery only while the group stays unique.
  const row={task:'human',page:'p',owner:'local',name:'Login',origin,entry:'0'.repeat(64),humanOnly:1};
  const fixture={...registry,db:{prepare:sql=>({
    all:()=>sql.includes('FROM human_resume')?[row]:[],run:()=>{}
  })}};
  engine.tabRecovery={managed:true,dropHuman:{run(){}}};
  const attempts=[];
  engine.create=async (_meta,_owner,id)=>{
    attempts.push(id);
    throw Error('stop at workspace creation');
  };
  let calls=0;
  await restoreApprovedTabs(engine,fixture,async()=>[++calls===1?null:'t-match']);
  assert.deepEqual(attempts,['human']);
  calls=0;
  await restoreApprovedTabs(engine,fixture,async()=>[++calls===1?'t-match':null]);
  assert.deepEqual(attempts,['human'],'a vanished group cannot authorize recovery');
  assert.equal(adopted.length,3,'no agent adoption via group fallback');

});

test('Chromium session restore recovers a deep-background approved tab within readiness budget', { timeout: 45_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-bg-recovery-'));
  process.env.OPEN_BROWSER_STATE_DIR = dir;
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<title>${req.url}</title><main>Page ${req.url}</main><button>Save</button>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const { startApplication } = await import('./service.mjs');
  const { OpenBrowserClient } = await import('./sdk.mjs');
  const api = new OpenBrowserClient();
  let app;
  t.after(async () => {
    api.close();
    await app?.close().catch(() => {});
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  });
  app = await startApplication({ mode: 'chromium', headless: true });
  const ctx = app.sharedContext;
  const tabs = [];
  for (let i = 0; i < 8; i++) {
    const page = await ctx.newPage();
    await page.goto(`${origin}/tab-${i}`);
    tabs.push(page);
  }
  const savedKey = await tabs[1].evaluate(() => navigation.currentEntry.key);
  await tabs[1].bringToFront();
  const cdp = await ctx.newCDPSession(tabs[1]);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const ws = await api.workspace({method:'createWorkspace', params:{ name: 'Background resume' }});
  const bound = await app.hostCall('offerCurrentTab', {
    workspaceId: ws.workspaceId,
    targetId: targetInfo.targetId,
    origin,
    bindOnApproval: true,
  });
  const before = await api.workspace({method:'reattachPage', params:bound});
  for (let i = 4; i < 8; i++) await tabs[i].bringToFront();
  await app.close();

  const startedAt = Date.now();
  app = await startApplication({ mode: 'chromium', headless: true });
  const restartMs = Date.now() - startedAt;
  assert.ok(restartMs < 10_000, `expected restart under 10s readiness budget, got ${restartMs}ms`);
  const workspaces = await api.workspace({method:'getWorkspace'});
  assert.deepEqual(workspaces.map(item => item.workspaceId), [ws.workspaceId]);
  const fresh = await api.workspace({method:'reattachPage', params:bound});
  assert.equal(fresh.pageId, bound.pageId);
  assert.notEqual(fresh.controlGeneration, before.controlGeneration);
  assert.match(fresh.text, /Page \/tab-1/);
  const recoveredTab = app.sharedContext.pages().find(page => page.url() === `${origin}/tab-1`);
  assert.equal(await recoveredTab.evaluate(() => navigation.currentEntry.key), savedKey);
  const lastTab = app.sharedContext.pages().find(page => page.url() === `${origin}/tab-7`);
  assert.equal(await lastTab.evaluate(() => document.visibilityState), 'visible');
});
