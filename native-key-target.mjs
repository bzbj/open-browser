import { randomUUID } from 'node:crypto';

// Runs in the driver's isolated world. Only Chromium-resolved backend nodes
// enter this table. Never use a label, position or selector to retarget a key.
function keyTargets(inspect, confirm) {
  const nodes = new Map();
  let active;
  function state(node) {
    return node ? inspect.call(node, 'press') : {code:'stale_ref'};
  }
  return {
    bind(id, node) {
      if (nodes.size >= 64) nodes.delete(nodes.keys().next().value);
      nodes.set(id, new WeakRef(node));
      return state(node);
    },
    check(id, expected) {
      const node = nodes.get(id)?.deref();
      return node && (!expected || node === expected) ? state(node) : null;
    },
    arm(id, key, token) {
      const node = nodes.get(id)?.deref();
      const result = state(node);
      if (result.code) return result;
      node.focus();
      if (!node.isConnected || node.getRootNode().activeElement !== node)
        return {code:'target_not_actionable'};

      // A focus handler can schedule a second transfer between the focus
      // acknowledgement and keydown. Check the real event at capture time.
      active?.controller.abort();
      const controller = new AbortController();
      const entry = active = {token, controller, received:false};
      const listener = event => {
        if (!event.isTrusted || event.key !== key) return;
        if (event.type === 'keydown') {
          entry.received = event.composedPath()[0] === node && !state(node).code;
          if (entry.received) {
            controller.abort(); // Tab may legitimately move focus.
            confirm(token); // A navigation can destroy this world before keyup.
          }
        }
        if (!entry.received) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      };
      for (const type of ['keydown','keypress','keyup'])
        window.addEventListener(type, listener, {capture:true,signal:controller.signal});
      const timer = setTimeout(() => controller.abort(), 1000);
      controller.signal.addEventListener('abort', () => clearTimeout(timer), {once:true});
      return {code:null, focused:document.hasFocus()};
    },
    finish(token) {
      if (active?.token !== token) return false;
      const {controller, received} = active;
      active = undefined;
      controller.abort();
      return received;
    },
  };
}

export const keyTargetSlot = JSON.stringify('__openBrowserKeyTargets_' + randomUUID());
const bindingName = '__openBrowserKeyAck_' + randomUUID();
const bindings = new WeakMap();

export function keyTarget(page, frameId, backendId, inspect) {
  const id = Number(backendId);
  const evaluate = expression => page.evaluateIsolatedInFrame(frameId, expression);
  const lookup = call => evaluate(`globalThis[${keyTargetSlot}]?.${call}`);
  const token = randomUUID();
  const encoded = JSON.stringify(token);
  let armedContext, received = false;
  const onEvent = ({method,params}) => {
    if (method === 'Runtime.bindingCalled' && params.name === bindingName &&
        params.executionContextId === armedContext && params.payload === token) received = true;
  };
  async function check() {
    const context = page.frameContexts.get(frameId);
    const known = bindings.get(page);
    if (context && known?.get(id) === context) {
      const result = await lookup(`check(${id})`);
      if (result) return result;
    }
    if (!page.frameContexts.has(frameId)) await evaluate('0');
    const executionContextId = page.frameContexts.get(frameId);
    if (!executionContextId) return {code:'stale_ref'};
    await page.enableRuntimeEvents();
    if (!known || ![...known.values()].includes(executionContextId))
      await page.send('Runtime.addBinding', {name:bindingName, executionContextId});
    const {object} = await page.send('DOM.resolveNode', {backendNodeId:id, executionContextId});
    if (!object?.objectId) return {code:'stale_ref'};
    try {
      const result = await page.send('Runtime.callFunctionOn', {
        objectId:object.objectId, returnByValue:true, userGesture:false,
        functionDeclaration:`function() {
          const targets = globalThis[${keyTargetSlot}] ??= (${keyTargets})(${inspect}, globalThis[${JSON.stringify(bindingName)}]);
          return targets.bind(${id}, this);
        }`,
      });
      if (result.exceptionDetails || !result.result?.value) return {code:'stale_ref'};
      const cache = known || new Map();
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(id, executionContextId);
      bindings.set(page, cache);
      return result.result.value;
    } finally {
      await page.send('Runtime.releaseObject', {objectId:object.objectId}).catch(() => {});
    }
  }
  return {
    check,
    async focus(key) {
      page.on('cdpEvent', onEvent);
      armedContext = page.frameContexts.get(frameId);
      const name = JSON.stringify(key === 'Space' ? ' ' : key);
      // A child frame may need activation to focus its control. Associate
      // it only with the requested press, never with observation or title reads.
      const arm = () => page.evaluateIsolatedInFrame(frameId,
        `globalThis[${keyTargetSlot}]?.arm(${id},${name},${encoded})`,
        {userGesture:frameId !== page.mainFrameId});
      let result = await arm();
      if (!result || result.code === 'stale_ref') {
        result = await check();
        armedContext = page.frameContexts.get(frameId);
        if (!result.code) result = await arm();
      }
      if (!result || result.code) throw Object.assign(new Error('Key target unavailable'), result || {code:'stale_ref'});
      return result;
    },
    async finish() {
      try {
        // A navigation may destroy the world during this round trip. Keep the
        // authenticated event listener until both sources have settled.
        if (!received) {
          const local = await lookup(`finish(${encoded})`).catch(() => false);
          return received || local === true;
        }
        return true;
      } finally { page.off('cdpEvent', onEvent); }
    },
  };
}
