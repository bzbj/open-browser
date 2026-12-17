import { allowFixtureLoopback } from './benchmarks/loopback-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { launchBrowser } from './control.mjs';
import { createNativeCdpAdapter } from './native-cdp-adapter.mjs';

test('native CDP adapter observes a real Chromium target through the native driver', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<button>Save</button><input aria-label="Name">');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  let browser;
  let context;
  let adapter;
  try {
    browser = await launchBrowser({headless: true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    const cdpSession = await context.newCDPSession(page);
    const {targetInfo} = await cdpSession.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    const summary = await adapter.observe({targetId: targetInfo.targetId}, [origin], {limit: 20});
    assert.equal(summary.text, 'Save');
    assert.deepEqual(summary.details.map(({role, name}) => ({role, name})), [
      {role: 'button', name: 'Save'}, {role: 'textbox', name: 'Name'},
    ]);
    await cdpSession.detach();
  } finally {
    await adapter?.close().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    server.close();
  }
});

test('native CDP adapter reads an explicit canvas semantic bridge', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<canvas width="20" height="20"></canvas><script>globalThis.__openBrowserCanvasSnapshot=()=>({version:1,snapshotVersion:"v7",nodes:[{id:"n1",label:"Cube"}],edges:[],messages:[{role:"assistant",text:"Ready"}],attachments:[]})</script>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser, context, adapter, session;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  try {
    browser = await launchBrowser({headless:true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    const snapshot = await adapter.canvasSnapshot({targetId:targetInfo.targetId}, [origin]);
    assert.equal(snapshot.adapter, 'open-browser-canvas-bridge');
    assert.equal(snapshot.snapshotVersion, 'v7');
    assert.equal(snapshot.nodes[0].label, 'Cube');
  } finally {
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    server.close();
  }
});

test('native CDP adapter performs semantic actions and bounded waits', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    if (request.url === '/submitted') {
      setTimeout(() => response.end('Submitted'), 120);
      return;
    }
    response.end(`<!doctype html><a href="/submitted">Submit</a><button id="save" onclick="this.textContent='Saved'">Save</button>
      <input aria-label="Name"><select aria-label="Mode"><option value="a">A</option><option value="b">B</option></select>
      <script>setTimeout(() => document.body.insertAdjacentHTML('beforeend','<p>Ready</p>'), 80)</script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  let browser, context, adapter, session;
  try {
    browser = await launchBrowser({headless:true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    const tab = {targetId:targetInfo.targetId};
    const summary = await adapter.observeControls(tab, [origin], {limit:20});
    const save = summary.elements.find(element => element.role === 'button' && element.name === 'Save');
    const name = summary.elements.find(element => element.name === 'Name');
    const mode = summary.elements.find(element => element.name === 'Mode');
    assert.ok(save?.ref && name?.ref && mode?.ref);
    await adapter.nativeAction(tab, tab.nativeRefs.get(name.ref), {kind:'fill', value:'Ada'});
    await adapter.nativeAction(tab, tab.nativeRefs.get(mode.ref), {kind:'select', value:'b'});
    await adapter.nativeAction(tab, tab.nativeRefs.get(save.ref), {kind:'click'});
    assert.equal(await adapter.waitForCondition(tab, [origin], {text:'Saved'}), true);
    assert.equal(await adapter.waitForCondition(tab, [origin], {text:'Ready'}), true);
    const snapshot = tab.nativePage.snapshot.bind(tab.nativePage);
    let treeReads = 0;
    tab.nativePage.snapshot = options => {
      treeReads++;
      return snapshot(options);
    };
    const updated = await adapter.observeControls(tab, [origin], {limit:20}, summary.elements);
    assert.equal(updated.elements.find(item => item.name === 'Saved').ref, save.ref);
    assert.equal(treeReads, 0);
    await assert.rejects(adapter.observeControls(tab, [], {limit:20}, updated.elements), {code:'origin_denied'});
    const oldBackend = tab.nativeRefs.get(save.ref);
    await page.evaluate(() => {
      const button = document.querySelector('#save');
      button.replaceWith(button.cloneNode(true));
    });
    const replaced = await adapter.observeControls(tab, [origin], {limit:20}, updated.elements);
    const replacement = replaced.elements.find(item => item.name === 'Saved');
    assert.notEqual(tab.nativeRefs.get(replacement.ref), oldBackend);
    assert.equal(treeReads, 1);
    const frameTree = tab.nativePage.frameTree.bind(tab.nativePage);
    let frameReads = 0;
    tab.nativePage.frameTree = () => {
      frameReads++;
      return frameTree();
    };
    await page.evaluate(() => {
      window.keyEvents = [];
      for (const type of ['keydown', 'keyup']) {
        document.querySelector('input').addEventListener(type, event => {
          window.keyEvents.push([event.type, event.key, event.isTrusted]);
        });
      }
    });
    await adapter.nativeAction(tab, tab.nativeRefs.get(name.ref), {kind:'press', key:'End'});
    await adapter.nativeAction(tab, tab.nativeRefs.get(name.ref), {kind:'press', key:'q'});
    assert.equal(await page.evaluate(() => document.querySelector('input').value), 'Adaq');
    assert.deepEqual(await page.evaluate(() => window.keyEvents), [
      ['keydown', 'End', true], ['keyup', 'End', true],
      ['keydown', 'q', true], ['keyup', 'q', true],
    ]);
    assert.equal(frameReads, 0);
    // Force a transfer after focus has been acknowledged but before real
    // input reaches the renderer. Both key events must retain their order.
    const driver = tab.nativePage;
    const keyEvent = driver.keyEvent;
    let moved;
    driver.keyEvent = async function(...args) {
      moved ??= page.evaluate(() => {
        const button = document.querySelector('#save');
        button.onclick = () => { button.textContent = 'Wrong target'; };
        button.focus();
      });
      await moved;
      return keyEvent.apply(this, args);
    };
    try {
      await assert.rejects(adapter.nativeAction(tab, tab.nativeRefs.get(name.ref), {kind:'press', key:'Enter'}),
        {code:'target_not_actionable'});
      assert.equal(await page.evaluate(() => document.querySelector('#save').textContent), 'Saved');
    } finally {
      driver.keyEvent = keyEvent;
    }
    const link = summary.elements.find(element => element.name === 'Submit');
    await adapter.nativeAction(tab, tab.nativeRefs.get(link.ref), {kind:'press', key:'Enter'});
    assert.equal(await page.evaluate(() => location.pathname), '/submitted');
    await page.goto(origin + '/');
    const reset = await adapter.observeControls(tab, [origin], {limit:20});
    const newLink = reset.elements.find(element => element.name === 'Submit');
    await adapter.nativeAction(tab, tab.nativeRefs.get(newLink.ref), {kind:'click'});
    assert.equal(await page.evaluate(() => location.pathname), '/submitted');
  } finally {
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    server.close();
  }
});

test('native CDP network policy continues allowed documents and blocks disallowed redirects', async () => {
  let destinationHits = 0;
  const destination = createServer((request, response) => {
    destinationHits++;
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<b>unexpected</b>');
  });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  const destinationOrigin = `http://127.0.0.1:${destination.address().port}`;
  const source = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, {location: destinationOrigin + '/landing'});
      response.end();
      return;
    }
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<b>allowed</b>');
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const sourceOrigin = `http://127.0.0.1:${source.address().port}`;
  let browser, context, adapter, session, release;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  try {
    browser = await launchBrowser({headless:true});
    context = await browser.newContext();
    const page = await context.newPage();
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    release = await adapter.installNetworkPolicy({targetId:targetInfo.targetId}, {
      origins: new Set([sourceOrigin]), resourceOrigins: new Set(),
    });
    await page.goto(sourceOrigin + '/', {waitUntil:'domcontentloaded'});
    assert.equal(await page.locator('body').innerText(), 'allowed');
    await page.goto(sourceOrigin + '/redirect', {waitUntil:'domcontentloaded', timeout:3000});
    assert.equal(destinationHits, 0);
  } finally {
    await release?.().catch(() => {});
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    source.close();
    destination.close();
  }
});

test('native CDP passive resources omit profile credentials and referrers', async () => {
  const assetRequests = [];
  const asset = createServer((request, response) => {
    assetRequests.push(request.headers);
    response.writeHead(200, {'content-type':'image/svg+xml', 'set-cookie':'asset-secret=never-share'});
    response.end('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>');
  });
  asset.listen(0, '127.0.0.1');
  await once(asset, 'listening');
  const assetOrigin = `http://127.0.0.1:${asset.address().port}`;
  const pageServer = createServer((request, response) => {
    response.writeHead(200, {'content-type':'text/html; charset=utf-8', 'set-cookie':'profile-secret=never-share'});
    response.end(`<img src="${assetOrigin}/asset.svg"><script>setTimeout(() => { const image = new Image(); image.src = '${assetOrigin}/asset.svg?second'; document.body.append(image); }, 80)</script>`);
  });
  pageServer.listen(0, '127.0.0.1');
  await once(pageServer, 'listening');
  const pageOrigin = `http://127.0.0.1:${pageServer.address().port}`;
  let browser, context, adapter, session, release;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  try {
    browser = await launchBrowser({headless:true});
    context = await browser.newContext();
    await allowFixtureLoopback(context, pageOrigin);
    const page = await context.newPage();
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    release = await adapter.installNetworkPolicy({targetId:targetInfo.targetId}, {
      origins: new Set([pageOrigin]), resourceOrigins: new Set([assetOrigin]),
    });
    await page.goto(pageOrigin + '/', {waitUntil:'load'});
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(assetRequests.length, 2);
    for (const headers of assetRequests) {
      assert.ok(!headers.cookie);
      assert.ok(!headers.authorization);
      assert.ok(!headers.referer);
    }
  } finally {
    await release?.().catch(() => {});
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    pageServer.close();
    asset.close();
  }
});

test('native target state reports stale and obscured references before dispatch', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<button>Save</button><div id="cover" style="position:fixed;inset:0;background:#fff"></div>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browserEnv = process.env.OPEN_BROWSER_NATIVE_CDP;
  process.env.OPEN_BROWSER_NATIVE_CDP = '1';
  let browser, context, adapter, session;
  try {
    browser = await launchBrowser({headless:true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    const tab = {targetId:targetInfo.targetId};
    const summary = await adapter.observeControls(tab, [origin], {limit:20});
    const save = summary.elements.find(element => element.role === 'button' && element.name === 'Save');
    assert.ok(save?.ref);
    const ref = tab.nativeRefs.get(save.ref);
    const obscured = await adapter.targetState(tab, ref, 'click');
    assert.equal(obscured.code, 'target_obscured');
    await page.evaluate(() => document.querySelector('#cover').remove());
    const clear = await adapter.targetState(tab, ref, 'click');
    assert.equal(clear.code, null);
    const key = await adapter.targetState(tab, ref, 'press');
    assert.equal(key.code, null);
    const {x, y} = await adapter.targetBounds(tab, ref);
    assert.deepEqual(key.center, {x, y});
    // A sticky header can obscure a link even when it is inside the viewport.
    await page.evaluate(() => {
      document.body.innerHTML = '<div style="height:150vh"></div><a href="#report">Report</a>' +
        '<div style="height:150vh"></div><header style="position:fixed;inset:0 0 auto;height:80px;background:white"></header>';
      window.scrollTo(0,document.querySelector('a').getBoundingClientRect().top-20);
    });
    const links = await adapter.observeControls(tab,[origin],{limit:20});
    const link = links.elements.find(e => e.name === 'Report' && e.role === 'link');
    assert.ok(link);
    assert.equal(await page.evaluate(()=>document.elementFromPoint(12,25).tagName),'HEADER');
    const state = await adapter.targetState(tab,tab.nativeRefs.get(link.ref),'click');
    assert.equal(state.code,null);
    assert.equal(await page.evaluate(()=>document.querySelector('a').getBoundingClientRect().top>80),true);
    assert.equal(await page.evaluate(()=>location.hash),'');
    // A semantic control outside the standard button/link set gets the same
    // non-dispatching reposition and hit test.
    await page.evaluate(()=>{
      const item=document.querySelector('a');
      item.outerHTML='<div role="switch" aria-checked="false" tabindex="0">Alerts</div>';
      window.scrollBy(0,document.querySelector('[role=switch]').getBoundingClientRect().top-20);
    });
    const controls=await adapter.observeControls(tab,[origin],{limit:20});
    const toggle=controls.elements.find(e=>e.role==='switch' && e.name==='Alerts');
    assert.ok(toggle);
    assert.equal((await adapter.targetState(tab,tab.nativeRefs.get(toggle.ref),'click')).code,null);
    assert.equal(await page.evaluate(()=>document.querySelector('[role=switch]').getAttribute('aria-checked')),'false');


  } finally {
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (browserEnv === undefined) delete process.env.OPEN_BROWSER_NATIVE_CDP;
    else process.env.OPEN_BROWSER_NATIVE_CDP = browserEnv;
    server.close();
  }
});

test('native CDP exposes real Chromium console events once per call and detaches cleanly', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<p>Console fixture</p>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser, context, adapter, session, detachConsole;
  try {
    browser = await launchBrowser({headless: true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    const facadeMessages = [];
    page.on('console', message => facadeMessages.push({type: message.type(), text: message.text()}));
    await page.enableConsoleEvents();

    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});
    const adapterMessages = [];
    detachConsole = await adapter.attachConsole({targetId: targetInfo.targetId}, entry => adapterMessages.push(entry));

    await page.evaluate(() => {
      console.log('native-log', 123);
      console.warn('native-warn');
    });
    for (let attempt = 0; attempt < 40 && (facadeMessages.length < 2 || adapterMessages.length < 2); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(facadeMessages, [
      {type: 'log', text: 'native-log 123'},
      {type: 'warning', text: 'native-warn'},
    ]);
    assert.deepEqual(adapterMessages.map(({type, text}) => ({type, text})), [
      {type: 'log', text: 'native-log 123'},
      {type: 'warning', text: 'native-warn'},
    ]);

    await detachConsole();
    detachConsole = undefined;
    await page.evaluate(() => console.error('after-detach'));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(adapterMessages.length, 2);
    // Service navigation invalidates the document on the host session. Its
    // first inline log must use that same ordered stream, even when the
    // adapter connection has a separate session for this target.
    const host = page.nativePage;
    const before = host.listenerCount('cdpEvent');
    detachConsole = await adapter.attachConsole({targetId:targetInfo.targetId, page}, entry => adapterMessages.push(entry));
    assert.equal(host.listenerCount('cdpEvent'), before + 1);
    await page.evaluate(() => console.log('host-stream'));
    assert.equal(adapterMessages.at(-1).text, 'host-stream');
    await detachConsole();
    detachConsole = undefined;
    assert.equal(host.listenerCount('cdpEvent'), before);
  } finally {
    await detachConsole?.().catch(() => {});
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.close();
  }
});

test('native CDP canvasSnapshot falls back explicitly on pure canvas and throwing bridge', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    if (request.url === '/throwing') {
      return response.end('<canvas width="40" height="40"></canvas><script>globalThis.__openBrowserCanvasSnapshot=()=>{throw new Error("bridge_boom")}</script>');
    }
    response.end('<canvas width="40" height="40"></canvas>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser, context, adapter, session;
  try {
    browser = await launchBrowser({headless: true});
    context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + '/');
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    adapter = await createNativeCdpAdapter(browser, {portFile: browser.host.portFile});

    const pure = await adapter.canvasSnapshot({targetId: targetInfo.targetId}, [origin]);
    assert.equal(pure.adapter, 'unsupported');
    assert.equal(pure.reason, 'canvas_without_semantic_adapter');
    assert.deepEqual(pure.nodes, []);

    await page.goto(origin + '/throwing');
    const throwing = await adapter.canvasSnapshot({targetId: targetInfo.targetId}, [origin]);
    assert.equal(throwing.adapter, 'unsupported');
    assert.equal(throwing.reason, 'canvas_without_semantic_adapter');
  } finally {
    await adapter?.close().catch(() => {});
    await session?.detach().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.close();
  }
});

test('navigation uses its own remaining budget for exactly one dispatch',async t=>{
  const {DirectCdpConnection}=await import('./direct-cdp.mjs');
  const browser=await launchBrowser({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const adapter=await createNativeCdpAdapter(browser,{portFile:browser.host.portFile});
  t.after(()=>adapter.close());
  const send=t.mock.method(DirectCdpConnection.prototype,'send');
  await adapter.navigate({targetId:page.nativePage.targetId},'data:text/html,Ready',{timeoutMs:15000});
  const calls=send.mock.calls.filter(x=>x.arguments[0]==='Page.navigate');
  assert.equal(calls.length,1);
  const budget=calls[0].arguments[2]?.timeoutMs;
  assert.ok(budget>0 && budget<=15000);
});

test('a failed navigation never accepts the previous same-origin document or leaks a CDP deadline', async t => {
  const {CdpTimeoutError} = await import('./direct-cdp.mjs');
  const browser = await launchBrowser({headless:true});
  t.after(() => browser.close());
  const adapter = await createNativeCdpAdapter(browser,{portFile:browser.host.portFile});
  t.after(() => adapter.close());
  const tab = {targetId:'test'};
  const url = 'https://example.test/new';
  const page = {
    navigate:async () => ({errorText:'net::ERR_BLOCKED_BY_CLIENT'}),
    info:async () => ({url:'https://example.test/old'}),
    evaluate:async () => 'https://example.test/old',
  };
  t.mock.method(adapter.targets,'attach', async () => page);
  await assert.rejects(adapter.navigate(tab,url), {code:'navigation_failed'});
  page.navigate = async () => ({});
  const timeout = Object.assign(new Error('protocol timeout'), {
    code:'cdp_error', cause:new CdpTimeoutError('Target.getTargetInfo',1),
  });
  page.info = async () => {throw timeout;};
  await assert.rejects(adapter.navigate(tab,url), {code:'navigation_timeout'});
  const unrelated = Object.assign(new Error('protocol error'), {code:'cdp_error'});
  page.info = async () => {throw unrelated;};
  await assert.rejects(adapter.navigate(tab,url), e => e === unrelated);
});
