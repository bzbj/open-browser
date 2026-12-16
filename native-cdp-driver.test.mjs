import assert from 'node:assert/strict';
import test from 'node:test';
import { NativePageFacade } from './native-page-facade.mjs';
import { createNativeTargetManager } from './native-cdp-driver.mjs';

class FakeTransport {
  constructor() {
    this.calls = [];
    this.targets = [{targetId: 'page-1', type: 'page', url: 'https://example.test/'}];
    this.text = '';
  }

  async send(method, params, sessionId) {
    this.calls.push({method, params, sessionId});
    switch (method) {
      case 'Target.getTargets': return {targetInfos: this.targets};
      case 'Target.attachToTarget': return {sessionId: 'session-1'};
      case 'Target.getTargetInfo': return {targetInfo: this.targets[0]};
      case 'Accessibility.getFullAXTree': return {nodes: [
        {nodeId: 'root', role: {value: 'RootWebArea'}, name: {value: 'Example'}, childIds: ['button']},
        {nodeId: 'button', backendDOMNodeId: 7, role: {value: 'button'}, name: {value: 'Save'}, properties: [{name: 'disabled', value: {value: false}}]},
      ]};
      case 'Accessibility.getPartialAXTree': return {nodes: [
        {nodeId: 'button', backendDOMNodeId: params.backendNodeId, role: {value: 'button'}, name: {value: 'Save'}},
      ]};
      case 'DOM.getBoxModel': return {model: {content: [0, 0, 0, 20, 100, 20, 100, 0]}};
      case 'DOM.resolveNode': return {object: {objectId: 'object-7'}};
      case 'Runtime.callFunctionOn': return {result: {value: true}};
      case 'Runtime.releaseObject': return {};
      case 'Runtime.evaluate': return {result: {value: this.text.includes('Ready')}};
      case 'Runtime.enable': return {};
      case 'Page.navigate': return {frameId: 'frame-1'};
      case 'Emulation.setFocusEmulationEnabled':
      case 'DOM.focus':
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent': return {};
      case 'Target.detachFromTarget':
      case 'Target.closeTarget': return {};
      default: throw new Error(`Unexpected method ${method}`);
    }
  }
}

test('input transitions visit exactly the live default worlds after context churn', async () => {
  const transport = new FakeTransport();
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  const facade = new NativePageFacade(page);
  const send = (method, params, sessionId = page.sessionId) => manager.handleEvent({method, params, sessionId});
  for (let mask = 0; mask < 64; mask++) {
    send('Runtime.executionContextsCleared', {});
    const expected = [];
    for (let id = 1; id <= 3; id++) {
      const uniqueId = String(mask) + '-' + id;
      const isDefault = Boolean(mask & (1 << (id - 1)));
      send('Runtime.executionContextCreated', {context:{id, uniqueId, auxData:{isDefault}}});
      send('Runtime.executionContextDestroyed', {executionContextId:id}, 'other-session');
      if (mask & (1 << (id + 2))) send('Runtime.executionContextDestroyed', {executionContextId:id});
      else if (isDefault) expected.push(uniqueId);
    }
    const start = transport.calls.length;
    for (const frame of await facade.inputGuardFrames()) await frame.evaluate(() => true);
    const calls = transport.calls.slice(start).filter(c => c.method === 'Runtime.evaluate');
    assert.deepEqual(calls.map(c => c.params.uniqueContextId), expected);
  }
  assert.equal(transport.calls.filter(c => c.method === 'Runtime.enable').length, 1);
  await manager.detach(page);
});

test('native target manager discovers, attaches and detaches page targets', async () => {
  const transport = new FakeTransport();
  const manager = createNativeTargetManager(transport);
  assert.deepEqual(await manager.pagesList(), transport.targets);
  const page = await manager.attachFirst({url: 'https://example.test/'});
  assert.equal(page.sessionId, 'session-1');
  assert.equal((await manager.attach('page-1')), page);
  await manager.detach(page);
  assert.equal(manager.pages.size, 0);
  assert.deepEqual(transport.calls.map(call => call.method), [
    'Target.getTargets', 'Target.getTargets', 'Target.attachToTarget', 'Target.getTargets', 'Target.detachFromTarget',
  ]);
});

test('native page supports accessibility snapshots and direct input operations', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const snapshot = await page.snapshot({interestingOnly: true});
  assert.equal(snapshot.nodes.find(node => node.ref === '7').name, 'Save');
  assert.equal(snapshot.nodes.find(node => node.ref === '7').properties.disabled, false);
  await page.click(7);
  await page.fill(7, 'value');
  assert.deepEqual(await page.navigate('https://example.test/next'), {frameId: 'frame-1'});
  const methods = transport.calls.map(call => call.method);
  assert.ok(methods.includes('Input.dispatchMouseEvent'));
  assert.ok(methods.includes('Runtime.callFunctionOn'));
  assert.ok(methods.includes('Page.navigate'));
});

test('native page scopes accessibility snapshots through the partial-tree protocol', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const snapshot = await page.snapshot({root: 7, interestingOnly: true});
  assert.deepEqual(snapshot.nodes.map(node => node.ref), ['7']);
  const request = transport.calls.find(call => call.method === 'Accessibility.getPartialAXTree');
  assert.deepEqual(request.params, {backendNodeId: 7, fetchRelatives: true, interestingOnly: true});
  await assert.rejects(page.snapshot({root: 0}), {name: 'TypeError'});
});

test('native page waitForText enforces timeout and resolves after a matching evaluation', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await assert.rejects(page.waitForText('Missing', {timeoutMs: 2, pollMs: 1}), {code: 'wait_timeout'});
  transport.text = 'Ready';
  assert.equal(await page.waitForText('Ready', {timeoutMs: 10}), true);
});

test('native page validates unsafe navigation and stale operations', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await assert.rejects(page.navigate('file:///tmp/private'), {code: 'invalid_url'});
  await page.close();
  await assert.rejects(page.evaluate('1 + 1'), {code: 'target_closed'});
});

test('native target manager evicts sessions after target lifecycle events', async () => {
  const transport = new FakeTransport();
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  manager.handleEvent({method: 'Target.targetInfoChanged', params: {
    targetInfo: {targetId: 'page-1', type: 'page', url: 'https://example.test/next'},
  }});
  assert.equal(page.targetInfo.url, 'https://example.test/next');
  manager.handleEvent({method: 'Target.detachedFromTarget', params: {sessionId: page.sessionId}});
  assert.equal(page.closed, true);
  assert.equal(manager.pages.size, 0);
  const replacement = await manager.attach('page-1');
  assert.notEqual(replacement, page);
  manager.handleEvent({method: 'Target.targetDestroyed', params: {targetId: 'page-1'}});
  assert.equal(replacement.closed, true);
  assert.equal(manager.pages.size, 0);
});

test('native page keyEvent maps digits, modifiers and navigation keys with virtual key codes', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await page.keyboard.down('Shift');
  await page.keyboard.down('7');
  await page.keyboard.up('7');
  await page.keyboard.up('Shift');
  await page.keyboard.down('Home');
  await page.keyboard.up('Home');
  const keyCalls = transport.calls.filter(call => call.method === 'Input.dispatchKeyEvent').map(call => call.params);
  assert.equal(keyCalls[0].code, 'ShiftLeft');
  assert.equal(keyCalls[0].windowsVirtualKeyCode, 16);
  assert.equal(keyCalls[1].code, 'Digit7');
  assert.equal(keyCalls[1].windowsVirtualKeyCode, 55);
  assert.equal(keyCalls[4].code, 'Home');
  assert.equal(keyCalls[4].windowsVirtualKeyCode, 36);
});

test('native page click emulates focus, uses button none on mouseMoved, and returns on dialog event', async () => {
  const transport = new FakeTransport();
  const originalSend = transport.send.bind(transport);
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  transport.send = async (method, params = {}, sessionId) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      queueMicrotask(() => page.emit('cdpEvent', {method: 'Page.javascriptDialogOpening', params: {type: 'confirm', message: 'Save?'}}));
      return new Promise(() => {});
    }
    return originalSend(method, params, sessionId);
  };
  const result = await page.click(12);
  assert.equal(result.dialog, true);
  assert.ok(transport.calls.some(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.params.enabled === true));
  const move = transport.calls.find(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved');
  assert.equal(move?.params?.button, 'none');
});

test('native page click preserves obstruction diagnostics when the target changes before dispatch', async () => {
  const transport = new FakeTransport();
  const originalSend = transport.send.bind(transport);
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  transport.send = async (method, params = {}, sessionId) => {
    if (method === 'Runtime.callFunctionOn') return {result: {value: {
      targetBounds: {x: 10, y: 20, width: 80, height: 24},
      element: 'div', inDialog: true, cause: 'foreground_dialog', nextAction: 'inspect_dialog',
      obstructionBounds: {x: 5, y: 6, width: 120, height: 40},
      dialogBounds: {x: 1, y: 2, width: 200, height: 100},
    }}};
    return originalSend(method, params, sessionId);
  };
  await assert.rejects(page.click(12), error => {
    assert.equal(error.code, 'target_obscured');
    assert.deepEqual(error.obstruction, {
      targetBounds: {x: 10, y: 20, width: 80, height: 24},
      element: 'div', inDialog: true, cause: 'foreground_dialog', nextAction: 'inspect_dialog',
      obstructionBounds: {x: 5, y: 6, width: 120, height: 40}, dialogBounds: {x: 1, y: 2, width: 200, height: 100},
    });
    return true;
  });
});

test('a click waits for delayed mouse release acknowledgement or a real dialog', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const send = transport.send.bind(transport);
  transport.send = async (method, params, sessionId) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      await new Promise(resolve => setTimeout(resolve, 275));
      throw new Error('Mouse release failed');
    }
    return send(method, params, sessionId);
  };
  await assert.rejects(page.click(12), /Mouse release failed/);
});

test('a click queues the press behind a compositor-buffered move and awaits release', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const send = transport.send.bind(transport);
  // The first gesture establishes the pointer on the new document.
  await page.click(12);
  let flushMove, timer;
  const order = [];
  transport.send = async (method, params, sessionId) => {
    if (method === 'Input.dispatchMouseEvent') {
      order.push(params.type);
      if (params.type === 'mouseMoved') return new Promise((resolve, reject) => {
        flushMove = resolve;
        timer = setTimeout(() => reject(new Error('Move requires an input flush')), 100);
      });
      if (params.type === 'mousePressed') {
        clearTimeout(timer);
        flushMove();
      }
    }
    return send(method, params, sessionId);
  };
  await page.click(12);
  assert.deepEqual(order, ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

test('the first press in each document waits for its initial pointer move', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const send = transport.send.bind(transport);
  let releaseMove, moved;
  transport.send = async (method, params, sessionId) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
      await new Promise(resolve => { releaseMove = resolve; moved(); });
    }
    return send(method, params, sessionId);
  };
  for (let index = 0; index < 2; index++) {
    const moveStarted = new Promise(resolve => { moved = resolve; });
    const click = page.click(12);
    await moveStarted;
    const presses = transport.calls.filter(call => call.params.type === 'mousePressed');
    assert.equal(presses.length, index);
    releaseMove();
    await click;
    page.invalidateExecutionContext();
  }
});

test('a targeted keypress focuses the control without creating pointer events', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await page.press(7, 'Enter');
  const commands = transport.calls.filter(call => call.method === 'DOM.focus' || call.method.startsWith('Input.'));
  assert.deepEqual(commands.map(call => call.params.type || call.method), ['DOM.focus', 'keyDown', 'keyUp']);
  assert.equal(commands[0].params.backendNodeId, 7);
  assert.equal(commands[1].params.windowsVirtualKeyCode, 13);
  assert.equal(commands[1].params.text, '\r');
  assert.deepEqual(transport.calls.filter(call => call.method === 'Emulation.setFocusEmulationEnabled')
    .map(call => call.params.enabled), [true, false]);
});

test('a delayed keydown failure still releases the key before restoring focus', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const send = transport.send.bind(transport);
  transport.send = async (method, params, sessionId) => {
    const result = await send(method, params, sessionId);
    if (params.type === 'keyDown') throw new Error('keydown acknowledgement lost');
    return result;
  };
  await assert.rejects(page.press(7, 'Enter'), /acknowledgement lost/);
  assert.deepEqual(transport.calls.slice(-3).map(call => call.params.type ?? call.params.enabled),
    ['keyDown', 'keyUp', false]);
});

test('a focused document still arms and verifies real keys without toggling emulation', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const trace = [];
  await page.press(7, 'Enter', {
    async focus(key) { trace.push(key); },
    async finish() { trace.push('finish'); return true; },
  }, {focused:true});
  assert.deepEqual(trace, ['Enter','finish']);
  assert.deepEqual(transport.calls.filter(call => call.method.startsWith('Emulation.') || call.method.startsWith('Input.'))
    .map(call => call.params.type), ['keyDown','keyUp']);
});

test('a tab losing focus during key preparation falls back before dispatch', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const target = {async focus() { return {focused:false}; }, async finish() { return true; }};
  await page.press(7, 'Enter', target, {focused:true});
  assert.deepEqual(transport.calls.filter(call => call.method.startsWith('Emulation.') || call.method.startsWith('Input.'))
    .map(call => call.params.type ?? call.params.enabled), [true, 'keyDown', 'keyUp', false]);
  target.finish = async () => false;
  await assert.rejects(page.press(7, 'Enter', target), {code:'target_not_actionable'});
});

test('a cancelled drag releases the button and stops sending moves', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const controller = new AbortController();
  const send = transport.send.bind(transport);
  transport.send = async (method, params, session) => {
    if (method === 'Input.dispatchMouseEvent' && params.buttons === 1) controller.abort();
    return send(method, params, session);
  };
  await assert.rejects(page.drag(7, 8, {signal:controller.signal}), {name:'AbortError'});
  assert.deepEqual(transport.calls.filter(c=>c.method.startsWith('Emulation.') || c.method.startsWith('Input.'))
    .map(c=>c.params.type ?? c.params.enabled), [true,'mouseMoved','mousePressed','mouseMoved','mouseReleased',false]);
});

test('only a missing isolated context can retry, once, with the original frame and options', async () => {
  const page = await createNativeTargetManager(new FakeTransport()).attach('page-1');
  const calls = [];
  let worlds = 0;
  page.send = async (method, params) => {
    if (method === 'Page.createIsolatedWorld') {
      assert.equal(params.frameId, 'child');
      return {executionContextId: ++worlds};
    }
    assert.equal(method, 'Runtime.evaluate');
    calls.push(params);
    if (calls.length === 2) return {result:{value:42}};
    if (calls.length === 3) return {exceptionDetails:{text:'Cannot find context in user script'}};
    throw new Error('Execution context was destroyed');
  };
  const options = {userGesture:true, awaitPromise:true, returnByValue:false};
  const evaluate = () => page.evaluateIsolatedInFrame('child', 'run()', options);
  assert.equal(await evaluate(), 42);
  await assert.rejects(evaluate(), {code:'evaluation_failed'});
  await assert.rejects(evaluate(), /Execution context was destroyed/);
  assert.deepEqual(calls, [1,2,2,3,4].map(contextId => ({expression:'run()', contextId, ...options})));
});

test('child frame commits and context destruction preserve unrelated control readers', async () => {
  const manager=createNativeTargetManager(new FakeTransport());
  const page=await manager.attach('page-1');
  const send=(method,params)=>manager.handleEvent({method,params,sessionId:page.sessionId});
  send('Page.frameNavigated',{frame:{id:'main',url:'https://example.org/'}});
  const generation=page.documentGeneration;
  page.frameContexts.set('main',11).set('child',22).set('peer',33);
  send('Page.frameNavigated',{frame:{id:'child',parentId:'main'}});
  assert.deepEqual([...page.frameContexts],[['main',11],['peer',33]]);
  page.frameContexts.set('child',44);
  send('Runtime.executionContextDestroyed',{executionContextId:22});
  assert.equal(page.frameContexts.get('child'),44);
  send('Runtime.executionContextDestroyed',{executionContextId:33});
  assert.deepEqual([...page.frameContexts],[['main',11],['child',44]]);
  assert.equal(page.documentGeneration,generation);
  send('Page.frameDetached',{frameId:'child'});
  assert.deepEqual([...page.frameContexts],[['main',11]]);
  send('Page.frameNavigated',{frame:{id:'main',url:'https://example.org/next'}});
  assert.equal(page.frameContexts.size,0);
  assert.ok(page.documentGeneration>generation);
  await manager.detach(page);
});
