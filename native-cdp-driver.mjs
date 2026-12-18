import { EventEmitter } from 'node:events';

/**
 * Small direct-CDP page driver.
 *
 * The driver deliberately depends on a transport. A transport only needs
 * `send(method, params, sessionId)` and may be backed by
 * the Node WebSocket client, a native host, or a test double.  This keeps the
 * browser protocol layer replaceable while the service migrates callers one
 * capability at a time.
 */

const PAGE_TARGET_TYPES = new Set(['page', 'webview']);

function transportCall(transport, method, params = {}, sessionId, options) {
  if (typeof transport?.send === 'function') return transport.send(method, params, sessionId, options);
  if (typeof transport?.request === 'function') return transport.request(method, params, sessionId, options);
  throw new TypeError('A direct CDP transport with send() or request() is required');
}

function cdpError(method, error) {
  const message = error?.message || String(error);
  const staleNode = method === 'DOM.resolveNode' && /does not belong to the document|node with given id/i.test(message);
  return Object.assign(new Error(`CDP ${method} failed: ${message}`), {
    code: staleNode ? 'stale_ref' : (typeof error?.code === 'string' ? error.code : 'cdp_error'),
    method,
    cause: error,
  });
}

function evaluationValue(result) {
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed';
    throw Object.assign(new Error(description), {code: 'evaluation_failed', details: result.exceptionDetails});
  }
  return result.result?.value;
}

function valueOfAxField(field) {
  if (field && typeof field === 'object' && 'value' in field) return field.value;
  return field;
}

function axProperties(node) {
  const output = {};
  for (const item of node.properties || []) {
    const name = item.name;
    if (!name) continue;
    output[name] = valueOfAxField(item.value);
  }
  if (node.value !== undefined) output.value = valueOfAxField(node.value);
  return output;
}

function quadCenter(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  if (xs.some(Number.isNaN) || ys.some(Number.isNaN)) return null;
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2,
  };
}

/** A single attached Chromium target controlled through raw CDP. */
export class NativeCdpPage extends EventEmitter {
  constructor(manager, targetId, sessionId, targetInfo = {}) {
    super();
    this.manager = manager;
    this.transport = manager.transport;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.targetInfo = targetInfo;
    this.closed = false;
    this.executionContextId = undefined;
    this.documentGeneration = 0;
    this.navigation = {documents:0, routes:0};
    this.pageEventsEnabled = false;
    this.runtimeEventsEnabled = false;
    this.documentContexts = new Map();
    this.frameContexts = new Map();
    let pointer = {x:0, y:0};
    this.mouse = {
      move: (x, y) => { pointer = {x, y}; return this.send('Input.dispatchMouseEvent', {type:'mouseMoved', x, y}); },
      down: ({button = 'left', clickCount = 1} = {}) => this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...pointer, button, clickCount}),
      up: ({button = 'left', clickCount = 1} = {}) => this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...pointer, button, clickCount}),
      click: async (x, y, {button = 'left', clickCount = 1} = {}) => {
        await this.mouse.move(x, y);
        await this.mouse.down({button, clickCount});
        await this.mouse.up({button, clickCount});
      },
      wheel: (deltaX = 0, deltaY = 0) => this.send('Input.dispatchMouseEvent', {type:'mouseWheel', ...pointer, deltaX, deltaY}),
    };
    this.keyboard = {
      down: key => this.keyEvent('keyDown', key),
      up: key => this.keyEvent('keyUp', key),
      insertText: text => this.send('Input.insertText', {text}),
    };
  }

  async send(method, params = {}, options) {
    if (this.closed) throw Object.assign(new Error('Target is closed'), {code: 'target_closed'});
    try {
      return await transportCall(this.transport, method, params, this.sessionId, options);
    } catch (error) {
      throw cdpError(method, error);
    }
  }

  async enablePageEvents(options) {
    if (this.pageEventsEnabled) return;
    await this.send('Page.enable', {}, options);
    await this.send('Page.setLifecycleEventsEnabled', {enabled: true}, options).catch(() => {});
    this.pageEventsEnabled = true;
  }

  async enableRuntimeEvents(options) {
    if (this.runtimeEventsEnabled) return;
    await this.send('Runtime.enable', {}, options);
    this.runtimeEventsEnabled = true;
  }

  waitForEvent(method, {timeout = 10_000} = {}) {
    if (typeof method !== 'string' || !method) throw new TypeError('method must be a non-empty string');
    return new Promise((resolve, reject) => {
      let timer;
      const listener = event => {
        if (event?.method !== method) return;
        cleanup();
        resolve(event.params || {});
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('cdpEvent', listener);
      };
      this.on('cdpEvent', listener);
      timer = setTimeout(() => {
        cleanup();
        reject(Object.assign(new Error(`Timed out waiting for ${method}`), {code: 'navigation_timeout'}));
      }, timeout);
    });
  }

  async info(options) {
    const result = await this.send('Target.getTargetInfo', {}, options);
    this.targetInfo = result.targetInfo || this.targetInfo;
    return this.targetInfo;
  }

  async navigate(url, options) {
    if (typeof url !== 'string' || !/^(?:https?|chrome-extension|chrome|about|data):/i.test(url)) {
      throw Object.assign(new TypeError('navigate requires an HTTP(S), extension, data or internal browser URL'), {code: 'invalid_url'});
    }
    const result = await this.send('Page.navigate', {url}, options);
    if (result?.frameId) this.mainFrameId = result.frameId;
    return result;
  }

  async title() {
    return this.evaluate('document.title');
  }

  async keyEvent(type, key, text) {
    if (typeof key !== 'string' || !key) throw new TypeError('key must be a non-empty string');
    const special = {
      Enter: {key:'Enter',code:'Enter',keyCode:13}, Tab:{key:'Tab',code:'Tab',keyCode:9},
      Escape:{key:'Escape',code:'Escape',keyCode:27}, Backspace:{key:'Backspace',code:'Backspace',keyCode:8},
      PageUp:{key:'PageUp',code:'PageUp',keyCode:33}, PageDown:{key:'PageDown',code:'PageDown',keyCode:34},
      ' ':{key:' ',code:'Space',keyCode:32}, Delete:{key:'Delete',code:'Delete',keyCode:46}, ArrowLeft:{key:'ArrowLeft',code:'ArrowLeft',keyCode:37},
      ArrowRight:{key:'ArrowRight',code:'ArrowRight',keyCode:39}, ArrowUp:{key:'ArrowUp',code:'ArrowUp',keyCode:38},
      ArrowDown:{key:'ArrowDown',code:'ArrowDown',keyCode:40}, Space:{key:' ',code:'Space',keyCode:32},
      Home:{key:'Home',code:'Home',keyCode:36}, End:{key:'End',code:'End',keyCode:35},
      Shift:{key:'Shift',code:'ShiftLeft',keyCode:16}, Control:{key:'Control',code:'ControlLeft',keyCode:17},
      Alt:{key:'Alt',code:'AltLeft',keyCode:18}, Meta:{key:'Meta',code:'MetaLeft',keyCode:91},
    }[key] || (/^[0-9]$/.test(key)
      ? {key, code:`Digit${key}`, keyCode:key.charCodeAt(0)}
      : {key, code:key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode:key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0});
    await this.send('Input.dispatchKeyEvent', {type, ...special, windowsVirtualKeyCode:special.keyCode,
      ...(text !== undefined && {text, unmodifiedText:text})});
    return {key};
  }

  async evaluate(expression, {uniqueContextId, timeoutMs, awaitPromise = false, returnByValue = true, userGesture = false} = {}) {
    if (typeof expression !== 'string' || !expression.trim()) throw new TypeError('expression must be a non-empty string');
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue, userGesture, ...(uniqueContextId && {uniqueContextId}),
    }, timeoutMs === undefined ? undefined : {timeoutMs});
    return evaluationValue(result);
  }

  async evaluateIsolated(expression, options = {}) {
    return this.evaluateIsolatedInFrame(this.mainFrameId, expression, options);
  }

  async frameTree() {
    const result = await this.send('Page.getFrameTree');
    const tree = result.frameTree;
    if (tree?.frame?.id) this.mainFrameId = tree.frame.id;
    return tree;
  }

  async evaluateIsolatedInFrame(frameId, expression, options = {}) {
    if (frameId !== undefined && (typeof frameId !== 'string' || !frameId)) throw new TypeError('frameId is required');
    if (!frameId) {
      frameId = (await this.frameTree())?.frame?.id;
    }
    if (!frameId) throw Object.assign(new Error('Frame is unavailable'), {code: 'target_unavailable'});
    // A renderer swap may invalidate the isolated context before its frame event.
    // Only retry a missing context, never an exception raised by the expression.
    let contextId = this.frameContexts.get(frameId);
    for (let attempt = 0; ; attempt++) {
      if (!contextId) {
        const world = await this.send('Page.createIsolatedWorld', {
          frameId, worldName: 'open-browser-native-driver-' + (attempt ? Date.now() : frameId),
          grantUniveralAccess: false,
        });
        contextId = world.executionContextId;
        this.frameContexts.set(frameId, contextId);
      }
      let result;
      try {
        result = await this.send('Runtime.evaluate', {
          expression, contextId, awaitPromise: options.awaitPromise ?? false,
          returnByValue: options.returnByValue ?? true, userGesture: options.userGesture ?? false,
        });
      } catch (error) {
        if (attempt || !/context with specified id|execution context was destroyed|cannot find context/i.test(String(error?.message)))
          throw error;
        this.frameContexts.delete(frameId);
        contextId = undefined;
        continue;
      }
      if (result.exceptionDetails) this.frameContexts.delete(frameId);
      return evaluationValue(result);
    }
  }

  invalidateExecutionContext() {
    this.executionContextId = undefined;
    this.frameContexts.clear();
    this.documentGeneration++;
  }

  /**
   * Return a compact semantic tree from Chromium's accessibility domain.
   * `backendDOMNodeId` is retained as the native ref. It is invalidated by
   * navigation or a renderer replacement, so callers must scope it to a page
   * snapshot and re-observe after a document change.
   */
  async snapshot({root = undefined, interestingOnly = false, frameId} = {}) {
    let result;
    if (root === undefined) {
      result = await this.send('Accessibility.getFullAXTree', {interestingOnly, ...(frameId && {frameId})});
    } else {
      const backendNodeId = Number(root);
      if (!Number.isSafeInteger(backendNodeId) || backendNodeId < 1)
        throw new TypeError('root must be a positive backend DOM node id');
      result = await this.send('Accessibility.getPartialAXTree', {
        backendNodeId, fetchRelatives: true, interestingOnly,
      });
    }
    const nodes = (result.nodes || []).map(node => {
      const role = valueOfAxField(node.role);
      const name = valueOfAxField(node.name);
      return {
        ref: node.backendDOMNodeId === undefined ? undefined : String(node.backendDOMNodeId),
        nodeId: node.nodeId,
        backendDOMNodeId: node.backendDOMNodeId,
        role: role === undefined ? undefined : String(role),
        name: name === undefined ? '' : String(name),
        properties: axProperties(node),
        childIds: Array.isArray(node.childIds) ? [...node.childIds] : [],
        ...(node.frameId ? {frameId: node.frameId} : {}),
      };
    }).filter(node => node.role !== undefined || node.name);
    return {targetId: this.targetId, sessionId: this.sessionId, nodes};
  }

  async document() {
    const result = await this.send('DOM.getDocument', {depth: -1, pierce: true});
    return result.root;
  }

  // Resolve a DOM object through the renderer and retain only its backend
  // node id.  This is used for controls represented by native HTML semantics
  // that Chromium's accessibility tree exposes without an actionable node,
  // such as a visible label associated with a hidden checkbox.
  async backendNodeForExpression(expression, contextId) {
    if (!contextId) await this.send('DOM.enable').catch(() => {});
    const evaluated = await this.send('Runtime.evaluate', {
      expression, ...(contextId && {contextId}),
      returnByValue: false,
      awaitPromise: false,
    });
    const objectId = evaluated.result?.objectId;
    if (!objectId) return undefined;
    try {
      const described = await this.send('DOM.describeNode', {objectId});
      return described.node?.backendNodeId;
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async boxFor(backendNodeId) {
    return this.#boxFor(backendNodeId);
  }

  async callNode(backendNodeId, functionDeclaration, value, options = {}) {
    return this.#callNode(backendNodeId, functionDeclaration, value, options);
  }

  async #boxFor(backendNodeId, border = false) {
    const result = await this.send('DOM.getBoxModel', {backendNodeId: Number(backendNodeId)});
    const model = result.model;
    const center = quadCenter(border && model?.border || model?.content || model?.border);
    if (!center) throw Object.assign(new Error('Node has no visible box'), {code: 'target_not_actionable'});
    return center;
  }

  async click(backendNodeId, {button = 'left', clickCount = 1, eventPage = this, resized = false, nodePage = this, frameId} = {}) {
    await nodePage.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(backendNodeId)}).catch(error => {
      if (!/method not found|unknown command|unexpected method/i.test(String(error?.message))) throw error;
    });
    let point = await nodePage.#boxFor(backendNodeId, !!frameId);
    const resolved = await nodePage.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId)}).catch(() => null);
    if (!resolved?.object?.objectId) throw Object.assign(new Error('Target detached'),{code:'stale_ref'});
    try {
      const hit = await nodePage.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: `function(point) {
          const root=this.getRootNode();
          const rect=this.getBoundingClientRect();
          // Box-model quads use the target viewport. A same-process
          // subframe's elementFromPoint expects its own viewport instead.
          const hit=self===top ? root.elementFromPoint(point.x,point.y)
            : root.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
          if (hit === this || this.contains(hit)) return null;
          if (!hit) {
            const dialog=this.closest('dialog:modal,[role="dialog"],[role="alertdialog"]');
            if (dialog && self===top && (rect.bottom>innerHeight || rect.right>innerWidth)) {
              // Enlarging the viewport cannot reveal a point clipped by a
              // parent box. Avoid changing page layout for an impossible hit.
              for (let child=this; child.parentElement; child=child.parentElement) {
                // Out-of-flow descendants can escape ancestor clipping.
                if (['absolute','fixed'].includes(getComputedStyle(child).position)) break;
                const parent=child.parentElement, style=getComputedStyle(parent);
                if (style.overflowClipMargin && style.overflowClipMargin!=='0px') break;
                if (style.overflowX==='clip' || style.overflowY==='clip') {
                  const box=parent.getBoundingClientRect();
                  if ((style.overflowX==='clip' && (point.x<box.left || point.x>=box.right)) ||
                      (style.overflowY==='clip' && (point.y<box.top || point.y>=box.bottom))) return {miss:true};
                }
                if (parent===dialog) break;
              }
              return {resize:{width:Math.ceil(Math.max(innerWidth,rect.right+20)),
                height:Math.ceil(Math.max(innerHeight,rect.bottom+20))}};
            }
            return {miss:true};
          }
          const bounds = hit.getBoundingClientRect();
          const dialog = hit.closest?.('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
          const targetBounds = this.getBoundingClientRect();
          return {element: hit.localName || 'other', inDialog: !!dialog,
            targetBounds: {x: targetBounds.x, y: targetBounds.y, width: targetBounds.width, height: targetBounds.height},
            cause: dialog ? 'foreground_dialog' : 'element_intercepts_pointer',
            nextAction: dialog ? 'inspect_dialog' : 'observe_target',
            obstructionBounds: {x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height},
            ...(dialog && (() => { const dialogBounds = dialog.getBoundingClientRect(); return {
              dialogBounds: {x: dialogBounds.x, y: dialogBounds.y, width: dialogBounds.width, height: dialogBounds.height},
            }; })())};
        }`,
        arguments: [{value: point}], returnByValue: true,
      });
      const {resize,miss} = hit.result?.value ?? {};
      if (resize && !resized && resize.width<=4096 && resize.height<=4096 && resize.width*resize.height<=8_000_000) {
        // Only change this target's layout. Re-resolve and hit-test the same
        // node before dispatch. Never retry an already dispatched click.
        await nodePage.send('Emulation.setDeviceMetricsOverride',{...resize,deviceScaleFactor:0,mobile:false});
        try { return await this.click(backendNodeId,{button,clickCount,eventPage,resized:true,nodePage,frameId}); }
        finally { await nodePage.send('Emulation.clearDeviceMetricsOverride').catch(()=>{}); }
      }
      if (resize || miss || hit.exceptionDetails)
        throw Object.assign(new Error('Target outside visible area'),{code:'target_not_actionable'});
      if (hit.result?.value && typeof hit.result.value === 'object') throw Object.assign(new Error('Target is obscured'), {
        code: 'target_obscured',
        obstruction: hit.result.value,
      });
    } finally {
      await nodePage.send('Runtime.releaseObject', {objectId: resolved.object.objectId}).catch(() => {});
    }

    if (frameId) {
      // The local hit alone cannot detect an overlay in the parent page.
      // Out-of-process frames have their own CDP viewport and backend IDs.
      let owner;
      if (nodePage !== this) {
        owner = (await this.send('DOM.getFrameOwner', {frameId})).backendNodeId;
        const {model} = await this.send('DOM.getBoxModel', {backendNodeId:owner});
        const [ax,ay,bx,by,,,dx,dy] = model.content;
        const {cssLayoutViewport:v} = await nodePage.send('Page.getLayoutMetrics');
        const u = point.x/v.clientWidth, w = point.y/v.clientHeight;
        if (!(u>=0 && u<1 && w>=0 && w<1))
          throw Object.assign(new Error('Outside frame'), {code:'target_not_actionable'});
        point = {x:ax+u*(bx-ax)+w*(dx-ax), y:ay+u*(by-ay)+w*(dy-ay)};
      }
      const hit = await this.send('DOM.getNodeForLocation', {x:Math.round(point.x), y:Math.round(point.y)});
      if (owner ? hit.backendNodeId !== owner : hit.frameId !== frameId)
        throw Object.assign(new Error('Frame is obscured'), {code:'target_obscured'});
    }
    // Emulate renderer focus without activating the tab or taking OS focus.
    const emulatedFocus = await this.send('Emulation.setFocusEmulationEnabled', {enabled: true})
      .then(() => true, () => false);
    let dialogListener;
    let dialogTriggered = false;
    try {
      const dialogOpened = new Promise(resolve => {
        dialogListener = event => {
          if (event?.method === 'Page.javascriptDialogOpening') {
            dialogTriggered = true;
            resolve();
          }
        };
        eventPage.on('cdpEvent', dialogListener);
      });
      // Dialogs can suspend either CDP command until the user responds.
      // Otherwise await Chromium's acknowledgement, including a late error.
      // Chromium buffers a lone pointer move until its next compositor frame.
      // Queue the press on the same ordered session to flush that move even
      // when the window is occluded. Release only after the press is confirmed.
      const moved = this.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point, button: 'none'});
      // On a fresh document Chromium can drop the first pointerdown if the
      // initial move has not arrived yet. Track the long-lived observer rather
      // than the transient input session, and prime again after navigation.
      if (eventPage.pointerDocument !== eventPage.documentGeneration) {
        await Promise.race([moved, dialogOpened]);
        if (dialogTriggered) return {point, backendNodeId: Number(backendNodeId), dialog: true};
        eventPage.pointerDocument = eventPage.documentGeneration;
      }
      const pressed = this.send('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button, clickCount});
      const acknowledgements = await Promise.race([dialogOpened, Promise.allSettled([moved, pressed])]);
      if (dialogTriggered) return {point, backendNodeId: Number(backendNodeId), dialog: true};
      if (acknowledgements[1].status === 'rejected') throw acknowledgements[1].reason;
      await Promise.race([dialogOpened, this.send('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button, clickCount})]);
      if (dialogTriggered) return {point, backendNodeId: Number(backendNodeId), dialog: true};
      if (acknowledgements[0].status === 'rejected') throw acknowledgements[0].reason;
      return {point, backendNodeId: Number(backendNodeId)};
    } finally {
      if (dialogListener) eventPage.off('cdpEvent', dialogListener);
      if (emulatedFocus && this === eventPage && !dialogTriggered) {
        await this.send('Emulation.setFocusEmulationEnabled', {enabled: false}).catch(() => {});
      }
    }
  }

  async hover(backendNodeId) {
    const point = await this.#boxFor(backendNodeId);
    await this.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
    return {point, backendNodeId: Number(backendNodeId)};
  }

  async scroll(backendNodeId, deltaX = 0, deltaY = 0) {
    const point = await this.#boxFor(backendNodeId);
    await this.send('Input.dispatchMouseEvent', {type: 'mouseWheel', ...point, deltaX, deltaY});
    return {point, backendNodeId: Number(backendNodeId)};
  }

  async press(backendNodeId, key, target, {focused = false} = {}) {
    if (typeof key !== 'string' || !key) throw new TypeError('key must be a non-empty string');
    if (!target) await this.#boxFor(backendNodeId);
    // DOM.focus selects the element. Background renderers additionally need
    // page-local focus emulation to receive trusted key events.
    let received;
    let emulate = !target || !focused;
    const enableFocus = () => this.send('Emulation.setFocusEmulationEnabled', {enabled:true});
    try {
      const focus = await Promise.allSettled([
        emulate ? enableFocus() : undefined,
        target ? target.focus(key) : this.send('DOM.focus', {backendNodeId: Number(backendNodeId)}),
      ]);
      for (const command of focus) if (command.status === 'rejected') throw command.reason;
      // The tab may have gone into the background since the hit test.
      if (!emulate && focus[1].value?.focused === false) {
        emulate = true;
        await enableFocus();
      }
      const text = key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
      // Send both events in order on this session. A lost acknowledgement
      // for keyDown must not leave the renderer with a stuck key.
      const events = await Promise.allSettled([
        this.keyEvent(text === undefined ? 'rawKeyDown' : 'keyDown', key, text),
        this.keyEvent('keyUp', key),
      ]);
      for (const event of events) if (event.status === 'rejected') throw event.reason;
    } finally {
      [received] = await Promise.all([
        target?.finish().catch(() => false),
        emulate && this.send('Emulation.setFocusEmulationEnabled', {enabled:false}).catch(() => {}),
      ]);
    }
    if (target && !received) throw Object.assign(new Error('Key delivery could not be verified'), {code:'target_not_actionable'});
    return {backendNodeId: Number(backendNodeId), key};
  }

  async fill(backendNodeId, value) {
    if (!Number.isInteger(Number(backendNodeId))) throw new TypeError('backendNodeId must be an integer');
    if (typeof value !== 'string') throw new TypeError('value must be a string');
    const resolved = await this.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId)});
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error('Node could not be resolved'), {code: 'stale_ref'});
    try {
      const result = await this.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(nextValue) {
          const node = this;
          if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.isContentEditable))
            throw new Error('Target is not editable');
          if (node.isContentEditable) node.textContent = nextValue;
          else {
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set;
            if (setter) setter.call(node, nextValue); else node.value = nextValue;
          }
          node.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:nextValue}));
          node.dispatchEvent(new Event('change', {bubbles:true}));
          return true;
        }`,
        arguments: [{value: value}],
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        try {
          await this.click(backendNodeId);
          await this.send('Input.insertText', {text: value}).catch(() => {});
          await this.send('Runtime.evaluate', {expression: `(() => { const node = document.activeElement; if (!node) return false; const value = ${JSON.stringify(value)}; const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set; if (setter) setter.call(node, value); else if ('value' in node) node.value = value; node.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:value})); node.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`, returnByValue:true, userGesture:true});
          return {backendNodeId: Number(backendNodeId), value};
        } catch {
          throw Object.assign(new Error(result.exceptionDetails.text || 'Fill failed'), {code: 'fill_failed'});
        }
      }
      return {backendNodeId: Number(backendNodeId), value};
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async selectOption(backendNodeId, value) {
    if (typeof value !== 'string') throw new TypeError('value must be a string');
    return this.#callNode(backendNodeId, `function(nextValue) {
      if (!(this instanceof HTMLSelectElement)) throw new Error('Target is not a select');
      const option = [...this.options].find(item => item.value === nextValue);
      if (!option) throw new Error('Select option was not found');
      this.value = nextValue;
      this.dispatchEvent(new Event('input', {bubbles:true}));
      this.dispatchEvent(new Event('change', {bubbles:true}));
      return true;
    }`, value);
  }

  async setChecked(backendNodeId, checked, options) {
    if (typeof checked !== 'boolean') throw new TypeError('checked must be boolean');
    const checkState = desired => this.#callNode(backendNodeId, `function(desired) {
      const node = this.control ?? this;
      if (!node.isConnected || (desired !== undefined && node.matches(':disabled,[aria-disabled="true"]'))) return null;
      if (node.matches('input[type=checkbox],input[type=radio]')) {
        // A click would invert an already correct value under the mixed indicator.
        if (node.indeterminate && node.checked === desired) node.indeterminate = false;
        return {checked:node.indeterminate ? 'mixed' : node.checked, radio:node.type === 'radio'};
      }
      if (!node.matches('[role=checkbox],[role=switch],[role=radio]')) return null;
      const value = node.getAttribute('aria-checked');
      return {checked:value === 'mixed' ? 'mixed' : value === 'true'};
    }`, desired, {userGesture:false});
    const initial = await checkState(checked);
    if (!initial) throw Object.assign(new Error('Target is not checkable'), {code:'target_not_actionable'});
    if (initial.checked === checked) return checked;
    if (initial.radio && !checked) {
      // Native radio activation cannot clear a selected radio. Preserve the
      // explicit clear operation without activating another member of its group.
      await this.#callNode(backendNodeId, `function() {
        const node = this.control ?? this;
        if (!node.checked) return;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set.call(node, false);
        node.dispatchEvent(new Event('input', {bubbles:true}));
        node.dispatchEvent(new Event('change', {bubbles:true}));
      }`);
    } else {
      const result = await this.click(backendNodeId, options);
      if (result.dialog) throw new Error('Check interrupted by dialog');
    }
    // A click handler may veto or roll back the change. Never replay it.
    if ((await checkState())?.checked !== checked) throw new Error('Checked state was not confirmed');
    return checked;
  }

  async #callNode(backendNodeId, functionDeclaration, value, options = {}) {
    const resolved = await this.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId),
      ...(options.executionContextId && {executionContextId:options.executionContextId})});
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error('Node could not be resolved'), {code: 'stale_ref'});
    try {
      const result = await this.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration, arguments: [{value}], awaitPromise: true, returnByValue: true,
        userGesture: options.userGesture ?? true,
      });
      if (result.exceptionDetails) throw Object.assign(new Error(result.exceptionDetails.text || 'Node operation failed'), {code: 'native_action_failed'});
      return result.result?.value;
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async waitForText(text, {timeoutMs = 5000, pollMs = 50} = {}) {
    if (typeof text !== 'string' || !text) throw new TypeError('text must be a non-empty string');
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RangeError('timeoutMs must be between 1 and 120000');
    const expression = `(() => document.body?.innerText?.includes(${JSON.stringify(text)}) === true)()`;
    const deadline = Date.now() + timeoutMs;
    do {
      if (await this.evaluate(expression)) return true;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Text was not found before the timeout'), {code: 'wait_timeout'});
  }

  async drag(sourceNodeId, destinationNodeId, {signal} = {}) {
    await this.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(sourceNodeId)}).catch(() => {});
    await this.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(destinationNodeId)}).catch(() => {});
    const source = await this.#boxFor(sourceNodeId);
    const destination = await this.#boxFor(destinationNodeId);
    signal?.throwIfAborted();
    // Background tabs can buffer each move for seconds. Keep the renderer
    // responsive for the gesture without activating the window or tab.
    await this.send('Emulation.setFocusEmulationEnabled', {enabled:true});
    let point;
    try {
      signal?.throwIfAborted();
      await this.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...source});
      signal?.throwIfAborted();
      await this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...source, button:'left', clickCount:1});
      point = source;
      // Deliver intermediate pointer events to drop zones along the path.
      for (let i = 1; i <= 12; i++) {
        signal?.throwIfAborted();
        const next = {x:source.x + (destination.x - source.x) * i / 12,
          y:source.y + (destination.y - source.y) * i / 12};
        await this.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...next, button:'left', buttons:1});
        point = next;
      }
    } finally {
      try {
        if (point) await this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', clickCount:1});
      } finally {
        await this.send('Emulation.setFocusEmulationEnabled', {enabled:false}).catch(() => {});
      }
    }
    return {source, destination, sourceNodeId:Number(sourceNodeId), destinationNodeId:Number(destinationNodeId)};
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await transportCall(this.transport, 'Target.closeTarget', {targetId: this.targetId});
    this.manager.forget(this);
  }
}

/** Discovers and attaches page targets through a direct CDP transport. */
export class NativeTargetManager {
  constructor(transport) {
    if (!transport) throw new TypeError('transport is required');
    this.transport = transport;
    this.pages = new Map();
    this.attaching = new Map();
    this.sessions = new Map();
    this.frameTargets = new Map();
    this.framePages = new Map();
  }

  // Lifecycle acknowledgements may arrive after a replacement was attached.
  // Only the object that owns an index entry can retire it.
  forget(page) {
    if (!page) return;
    page.closed = true;
    if (this.sessions.get(page.sessionId) === page) this.sessions.delete(page.sessionId);
    if (this.pages.get(page.targetId) === page) this.pages.delete(page.targetId);
    if (this.frameTargets.get(page.targetId) === page) this.frameTargets.delete(page.targetId);
    if (this.framePages.get(page.frameKey) === page) this.framePages.delete(page.frameKey);
  }

  reset() {
    for (const page of this.sessions.values()) this.forget(page);
    this.attaching.clear();
  }

  handleEvent(event = {}) {
    const {method, sessionId, params = {}} = event;
    if (method === 'Target.attachedToTarget' && params.sessionId) {
      if (params.targetInfo?.type === 'iframe') void this.#indexFrameSession(params.sessionId, params.targetInfo);
      return;
    }
    if (method === 'Target.detachedFromTarget') this.forget(this.sessions.get(params.sessionId));
    if (method === 'Target.targetDestroyed') {
      this.attaching.delete(params.targetId);
      this.forget(this.pages.get(params.targetId));
      this.forget(this.frameTargets.get(params.targetId));
    }
    if (method === 'Target.targetInfoChanged' && params.targetInfo) {
      const page = this.pages.get(params.targetInfo.targetId);
      if (page) page.targetInfo = mergeTargetInfo(page.targetInfo, params.targetInfo);
    }
    const page = this.sessions.get(sessionId);
    if (!page || page.closed) return;
    if (method === 'Runtime.executionContextCreated' && params.context?.auxData?.isDefault && params.context.uniqueId)
      page.documentContexts.set(params.context.id, params.context.uniqueId);
    // A child can commit between a main-page observation and DOM.resolveNode.
    // Retire only the affected isolated world, never an unrelated frame's.
    if (method === 'Runtime.executionContextDestroyed') {
      page.documentContexts.delete(params.executionContextId);
      for (const [frameId,id] of page.frameContexts) {
        if (id !== params.executionContextId) continue;
        if (frameId === page.mainFrameId) page.invalidateExecutionContext();
        else page.frameContexts.delete(frameId);
        break;
      }
    }
    if (method === 'Runtime.executionContextsCleared') {
      page.documentContexts.clear();
      page.invalidateExecutionContext();
    }
    if (method === 'Page.frameNavigated' && params.frame?.parentId) page.frameContexts.delete(params.frame.id);
    if (method === 'Page.frameDetached') page.frameContexts.delete(params.frameId);
    if (method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
      page.mainFrameId = params.frame.id;
      page.navigation.documents++;
      page.targetInfo = mergeTargetInfo(page.targetInfo, {url:params.frame.url});
      page.invalidateExecutionContext();
    }
    if (method === 'Page.navigatedWithinDocument' && params.frameId === page.mainFrameId)
      page.navigation.routes++;
    page.emit('cdpEvent', event);
    return true;
  }

  async #indexFrameSession(sessionId, targetInfo) {
    const {targetId} = targetInfo;
    this.forget(this.frameTargets.get(targetId));
    const page = new NativeCdpPage(this, targetId, sessionId, targetInfo);
    this.sessions.set(sessionId, page);
    this.frameTargets.set(targetId, page);
    const tree = await page.frameTree().catch(() => null);
    if (!tree?.frame?.id || page.closed) return this.forget(page);
    page.frameKey = tree.frame.id;
    this.framePages.set(page.frameKey, page);
  }

  pageForFrame(frameId) {
    const page = this.framePages.get(frameId);
    return page && !page.closed ? page : undefined;
  }

  async listTargets() {
    return (await this.listAllTargets()).filter(target => PAGE_TARGET_TYPES.has(target.type));
  }

  async listAllTargets() {
    const result = await transportCall(this.transport, 'Target.getTargets', {});
    return result.targetInfos || [];
  }

  async pagesList() {
    return this.listTargets();
  }

  async attach(targetId) {
    if (typeof targetId !== 'string' || !targetId) throw new TypeError('targetId is required');
    const existing = this.pages.get(targetId);
    if (existing && !existing.closed) return existing;
    const pending = this.attaching.get(targetId);
    if (pending) return pending;
    const promise = (async () => {
      const page = await this.#connect(targetId);
      this.sessions.set(page.sessionId, page);
      try {
        const info = (await this.listTargets()).find(target => target.targetId === targetId);
        if (page.closed || this.attaching.get(targetId) !== promise)
          throw Object.assign(new Error('Target closed during attach'), {code:'target_closed'});
        this.forget(existing);
        if (info) page.targetInfo = info;
        this.pages.set(targetId, page);
        return page;
      } catch (error) {
        this.forget(page);
        void this.detachTransient(page);
        throw error;
      }
    })();
    this.attaching.set(targetId, promise);
    try { return await promise; }
    finally { if (this.attaching.get(targetId) === promise) this.attaching.delete(targetId); }
  }

  async #connect(targetId) {
    const {sessionId} = await transportCall(this.transport, 'Target.attachToTarget', {targetId, flatten:true});
    if (!sessionId) throw Object.assign(new Error('Chromium did not return a sessionId'), {code:'target_unavailable'});
    return new NativeCdpPage(this, targetId, sessionId, {targetId});
  }

  // A modal dialog can block the input session. Keep listening on the
  // original observer and reuse its target metadata when available.
  async attachTransient(targetId) {
    if (typeof targetId !== 'string' || !targetId) throw new TypeError('targetId is required');
    const page = await this.#connect(targetId);
    page.targetInfo = this.pages.get(targetId)?.targetInfo ??
      (await this.listTargets()).find(target => target.targetId === targetId) ?? page.targetInfo;
    return page;
  }

  async detachTransient(page) {
    if (!page?.sessionId) return;
    page.closed = true;
    await transportCall(this.transport, 'Target.detachFromTarget', {sessionId: page.sessionId}).catch(() => {});
  }

  async attachAny(targetId) {
    return this.attach(targetId);
  }

  async attachFirst({url} = {}) {
    const targets = await this.listTargets();
    const target = targets.find(item => url === undefined || item.url === url);
    if (!target) throw Object.assign(new Error('No matching page target'), {code: 'target_not_found'});
    return this.attach(target.targetId);
  }

  async detach(page) {
    if (!page || page.manager !== this) throw new TypeError('page must belong to this manager');
    if (page.closed) return;
    await transportCall(this.transport, 'Target.detachFromTarget', {sessionId: page.sessionId});
    this.forget(page);
  }

  async close() {
    await Promise.all([...this.pages.values()].map(page => this.detach(page).catch(() => {})));
    this.reset();
  }
}

function mergeTargetInfo(previous = {}, next = {}) {
  return {
    ...previous,
    ...next,
    ...(next.url ? {url: next.url} : previous.url ? {url: previous.url} : {}),
  };
}

export function createNativeTargetManager(transport) {
  return new NativeTargetManager(transport);
}
