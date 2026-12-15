import { t as msg } from './i18n.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromiumHost, extensionId } from './chromium-host.mjs';
import { launchChromiumShell } from './chromium-shell.mjs';
import { BrowserService } from './engine-service.mjs';
import { desktopWorkspaces, extensionWorkspace, workspaceSyncView } from './workspace-state.mjs';

test('trusted extension sync preserves owner order, activity and page identity without reading page content', () => {
  let urlReads = 0;
  const workspaces = new Map();
  for (const [id, owner, mode] of [['a', 'one', 'agent'], ['b', 'two', 'human'], ['c', 'one', 'transferring']]) {
    const pageId = 'page-' + id;
    const tab = {id:pageId, title:'Page', page:{isClosed:() => false, url() { urlReads++; return 'https://example.org'; }}};
    const job = {kind:'act', pageId, stepKind:'click', dispatched:true, receipt:{state:'running', completedSteps:0}};
    workspaces.set(id, {id, owner, mode, agentName:owner, name:id, generation:'gen-' + id,
      pages:new Map([[pageId, tab]]), origins:new Set(['https://example.org']), credentials:new Map(),
      jobs:new Set(id === 'a' ? [job] : []), credentialRequests:new Map(id === 'c' ? [['pending', {}]] : []),
      securityChallenge:id === 'b' ? {provider:'fixture'} : null});
  }
  const expected = desktopWorkspaces(workspaces).map(ws => extensionWorkspace(ws));
  assert.equal(urlReads, 3);
  const sync = desktopWorkspaces(workspaces, workspaceSyncView);
  assert.equal(urlReads, 3);
  assert.deepEqual(sync, expected);
  assert.deepEqual(sync.map(ws => ws.workspaceId), ['a', 'c', 'b']);
  assert.equal(sync[0].currentPageId, 'page-a');
  assert.equal(sync[1].needsCredential, true);
  assert.equal(sync[2].needsHumanVerification, true);
  workspaces.get('a').pages.clear();
  workspaces.get('a').mode = 'human';
  workspaces.delete('c');
  const [transferred, second] = desktopWorkspaces(workspaces, workspaceSyncView);
  assert.deepEqual(transferred.pages, []);
  assert.equal(transferred.currentPageId, undefined);
  assert.equal(transferred.mode, 'human');
  assert.equal(second.workspaceId, 'b');
});

test('Chromium new-tab cockpit shows running agents and history only', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'open-browser-chromium-test-'));
  let context, host, engine, newtab;
  try {
    context = await launchChromiumShell({ profileDir: path.join(stateDir, 'profile'), headless: true });
    context.setDefaultTimeout(15_000);
    host = await chromiumHost(context);
    const worker = context.serviceWorkers().find(item => item.url().endsWith('/worker.js'));
    await worker.evaluate(() => { globalThis.qaCallCount = (globalThis.qaCallCount || 0) + 1; });
    assert.equal(await worker.evaluate(() => globalThis.qaCallCount), 1);
    engine = new BrowserService(context.browser(), {
      sharedContext: context, groupTab: host.groupTab, releaseTab: host.releaseTab,
      onActivity: host.onActivity, onActionTarget: host.onActionTarget,
    });
    const call = (method, params = {}) => engine.call(method, params, 'local');
  let showUnnamed = false;
    host.start(async (method, params) => {
      if (method === 'listAgentHistory') return [{ workspaceId: 'history', agentName: '历史 Agent', name: '已完成任务', state: 'completed', createdAt: Date.now(), recentOperation: { kind: 'act', state: 'completed', completedSteps: 2 } }];
      if (method === 'listEvents') return { events: [{ kind: 'operation', state: 'completed', operationId: 'history-op', completedSteps: 2 }], nextCursor: 1 };
    if (method === 'listWorkspaces' && showUnnamed) return [{ workspaceId: 'unnamed', agentName: 'Agent', name: '', mode: 'agent', pages: [], activity: {} }];
      return call(method, params);
    });
    const home = context.pages()[0];
    await home.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(home.url(), 'chrome://newtab/');
    assert.equal(await home.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    newtab = await context.newPage();
    await newtab.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
    await newtab.locator('#status').waitFor();
    await newtab.locator('#empty').waitFor();
    await newtab.getByText(msg('No agents are running.'), {exact:true}).waitFor();
    await newtab.getByText('历史 Agent · 已完成任务').waitFor();
    await newtab.getByRole('button', { name: msg("View activity") }).last().click();
    await newtab.getByText([msg('Operation'), msg('Completed')].join(' · ') + msg(' · Steps: {0}', 2) + ' · history-').waitFor();
    assert.match(await newtab.locator('#agent-prompt').inputValue(), /open-browser skill/i);
    assert.equal(await newtab.locator('#copy-prompt').innerText(), msg("Copy prompt"));
    await newtab.locator('#copy-prompt').click();
    await newtab.getByRole('button', { name: msg("Copied") }).waitFor();
    assert.equal(await newtab.locator('#profile-task, #start, #with-password').count(), 0);
    showUnnamed = true;
    await newtab.reload();
    await newtab.getByText('Agent · ' + msg('Untitled task')).waitFor();
    await newtab.getByText(msg("Name this task")).waitFor();
  } finally {
    host?.stop();
    await newtab?.close();
    await engine?.shutdown();
    await context?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('existing Chromium profiles hide saved group chips while retaining bookmark bar settings', async () => {
  const profileDir = await mkdtemp(path.join(tmpdir(),'open-browser-layout-'));
  let context;
  try {
    const directory = path.join(profileDir,'Default');
    await mkdir(directory);
    const file = path.join(directory,'Preferences');
    await writeFile(file,JSON.stringify({bookmark_bar:{show_tab_groups:true,show_on_all_tabs:true},vertical_tabs:{enabled:true}}));
    context = await launchChromiumShell({profileDir,headless:true});
    const settings = await context.newPage();
    await settings.goto('chrome://settings/appearance');
    assert.equal(await settings.evaluate(async () => (await chrome.settingsPrivate.getPref('bookmark_bar.show_tab_groups')).value),false);
    await context.close();
    context = null;
    const stored = JSON.parse(await readFile(file,'utf8'));
    assert.equal(stored.bookmark_bar.show_tab_groups,false);
    assert.equal(stored.bookmark_bar.show_on_all_tabs,true);
    assert.equal(stored.ack_existing_ntp_extensions,true);
  } finally {
    await context?.close();
    await rm(profileDir,{recursive:true,force:true});
  }
});

test('native new tabs keep the omnibox empty and navigation never appends the console URL', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'open-browser-new-tab-route-'));
  let context;
  try {
    context = await launchChromiumShell({ profileDir: path.join(stateDir, 'profile'), headless: true });
    const session = await context.browser().newBrowserCDPSession();
    const created = context.waitForEvent('page', { timeout: 10_000 });
    await session.send('Target.createTarget', { url: 'chrome://newtab/', background: true, focus: false });
    const page = await created;
    await page.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(page.url(), 'chrome://newtab/');
    assert.equal(await page.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    await page.goto('data:text/html,<title>typed</title>');
    assert.equal(await page.title(), 'typed');
    const {entries} = await page.nativePage.send('Page.getNavigationHistory');
    assert.ok(!entries.some(entry => entry.url === 'chrome-extension://' + extensionId + '/newtab.html'));
    const restored = context.waitForEvent('page', {timeout:10000});
    await session.send('Target.createTarget', {url:'chrome-extension://' + extensionId + '/newtab.html', background:true});
    const legacy = await restored;
    await legacy.waitForURL('chrome-extension://' + extensionId + '/newtab.html');
    const host = await chromiumHost(context);
    host.stop();
    await legacy.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(await legacy.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    const ordinary = await context.newPage();
    await ordinary.goto('data:text/html,<title>ordinary</title>');
    assert.equal(await ordinary.title(), 'ordinary');
    await session.detach();
  } finally {
    await context?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
