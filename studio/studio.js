'use strict';

const { t, applyDocument, setLocale, messageLabels, bindLanguageSelect } = globalThis.openBrowserI18n;
setLocale(document.documentElement.lang);
applyDocument(document);
const $ = id => document.getElementById(id);
const state = { access: '', config: {}, workspaces: [], workspace: '', page: '', detail: null, demoRetry: null, demoOperations: new Set(), refreshId: 0, entered: false };
const active = () => state.workspaces.find(w => w.workspaceId === state.workspace);
const currentPage = () => active()?.pages.find(p => p.pageId === state.page);
const timestamp = () => new Date().toLocaleTimeString(globalThis.openBrowserI18n.locale, { hour12: false });
const labels = messageLabels({ agent: "Agent in control", human: "User in control", transferring: "Transferring" });
const groups = () => [
  { id: 'attention', title: t("Needs attention") }, { id: 'running', title: t("Agent running") },
  { id: 'human', title: t("Take over") }, { id: 'idle', title: t("Idle") },
];
const phases = messageLabels({ idle: "Waiting for instructions", queued: "Queued", running: "Running", needs_credential: "Waiting for credentials",
  completed: "Completed", failed: "Action failed", cancelled: "Cancelled", outcome_unknown: "Result needs verification" });
const kinds = messageLabels({ openPage: "Open page", observe: "Observe page", act: "Page action" });
const stepKinds = messageLabels({ click: "Click", fill: "Fill", fillCredential: "Fill credential" });
const errorText = messageLabels({
  credential_required: "Supply the missing credential.", wrong_password: "The site rejected the username or password. Update it and try again.",
  pairing_failed: "This entry link has been used. Reopen the console from Open Browser.",
  unauthorized: "This entry link has expired. Reopen the console.",
  origin_not_allowed: "The new page is outside this workspace's allowed sites. Create another workspace.",
  login_form_changed: "The sign-in form changed. Read the page and try again.",
  human_control: "The user controls this tab. Return control to the agent first.",
});

const showLanguage = bindLanguageSelect($('interface-language'), async preference => {
  const settings = await post('/language', {preference});
  updateLanguage(settings);
  return settings;
}, notify);

function updateLanguage(settings) {
  const changed = settings.locale !== globalThis.openBrowserI18n.locale;
  setLocale(settings.locale);
  showLanguage(settings);
  if (!changed) return;
  applyDocument(document);
  paint();
  if (!$('observed-at').textContent) clearObservation();
  $('reveal').textContent = $('demo-secret').textContent ? t('Hide password') : t('Show password');
  if ($('activity').querySelector('time')) $('activity-count').textContent = t('Records: {0}', $('activity').children.length);
}

async function post(route, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.access) headers.Authorization = 'Bearer ' + state.access;
  const response = await fetch(route, { method: 'POST', headers, body: JSON.stringify(payload) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'request_failed');
  return data;
}
async function call(method, params = {}) {
  const data = await post('/call', { method, params });
  updateLanguage(data.language);
  return data.result;
}
function log(message) {
  const list = $('activity');
  list.querySelector('.empty')?.remove();
  const row = document.createElement('li');
  const time = document.createElement('time');
  time.textContent = timestamp();
  row.append(time, document.createTextNode(message));
  list.prepend(row);
  while (list.children.length > 20) list.lastElementChild.remove();
  $('activity-count').textContent = t("Records: {0}", list.children.length);
}
function notify(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}
function clearObservation() {
  $('snapshot').textContent = t("No observation yet");
  $('observed-at').textContent = '';
}
function choose(workspaceId) {
  state.workspace = workspaceId;
  state.page = '';
  state.detail = null;
  state.entered = true;
  state.refreshId++;
  sessionStorage.setItem('open-browser.selection', workspaceId);
  clearSensitiveInputs();
  clearObservation();
  notify('');
  paint();
}
function clearSensitiveInputs() {
  $('password').value = '';
  $('bind-value').value = '';
  $('credential-settings').open = false;
  $('demo-secret').textContent = '';
  $('demo-details').open = false;
  $('reveal').textContent = t("Show password");
}
function groupOf(w) {
  if (w.mode === 'human' || w.mode === 'transferring') return 'human';
  const a = w.activity || {};
  if (a.needsCredential || a.phase === 'failed' || a.phase === 'outcome_unknown') return 'attention';
  if (a.current || a.queued || a.phase === 'running' || a.phase === 'queued') return 'running';
  return 'idle';
}
function describe(operation) {
  if (!operation) return '';
  const kind = kinds[operation.kind] || t("Action");
  const status = operation.error === 'credential_required' ? t("Missing credential") :
    phases[operation.state] || operation.state;
  if (operation.state === 'running' && operation.stepKind) {
    return (stepKinds[operation.stepKind] || kind) + ' · ' + operation.completedSteps + '/' + operation.totalSteps;
  }
  return [kind, status].filter(Boolean).join(' · ');
}
function shortState(w) {
  if (w.mode !== 'agent') return labels[w.mode];
  const a = w.activity || {};
  if (a.needsCredential) return t("Waiting for credentials");
  return describe(a.current) || phases[a.phase] || t("Waiting for instructions");
}
function paintRail() {
  const byGroup = new Map(groups().map(g => [g.id, []]));
  for (const w of state.workspaces) byGroup.get(groupOf(w)).push(w);
  const view = groups().map(g => ({ ...g, items: byGroup.get(g.id).map(w => ({
    id: w.workspaceId, name: w.name || t("Workspace"), status: shortState(w),
    pages: w.pages.length, selected: w.workspaceId === state.workspace,
  })) }));
  const rail = $('workspaces');
  const signature = JSON.stringify(view);
  if (rail.dataset.view !== signature) {
    const focused = document.activeElement?.dataset.workspaceId;
    const blocks = view.map(group => {
      const block = document.createElement('div');
      block.className = 'group';
      block.dataset.group = group.id;
      block.dataset.empty = String(!group.items.length);
      block.setAttribute('role', 'group');
      block.setAttribute('aria-label', group.title);
      const header = document.createElement('div');
      header.className = 'group-header';
      const title = document.createElement('h3');
      title.textContent = group.title;
      const count = document.createElement('span');
      count.className = 'group-total';
      count.textContent = group.items.length;
      header.append(title, count);
      block.append(header);
      for (const row of group.items) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = row.selected ? 'ws active' : 'ws';
        item.dataset.workspaceId = row.id;
        if (row.selected) item.setAttribute('aria-current', 'true');
        const name = document.createElement('b');
        name.textContent = row.name;
        const status = document.createElement('small');
        status.textContent = row.status + ' · ' + t("Pages: {0}", row.pages);
        item.append(name, status);
        item.onclick = () => { if (state.workspace !== row.id) { choose(row.id); sync(); } };
        block.append(item);
      }
      return block;
    });
    rail.replaceChildren(...blocks);
    rail.dataset.view = signature;
    if (focused) Array.from(rail.querySelectorAll('button')).find(el => el.dataset.workspaceId === focused)?.focus({ preventScroll: true });
  }
  $('rail-empty').hidden = state.workspaces.length > 0;
  $('count').textContent = state.workspaces.length;
}
function credentialRequest() {
  const w = active();
  if (!w || w.mode !== 'agent') return null;
  const request = state.detail?.activity?.credentialRequest;
  if (request) return { ...request, workspaceId: w.workspaceId };
  if (state.demoRetry?.workspaceId === w.workspaceId && w.pages.some(p => p.pageId === state.demoRetry.pageId)) return state.demoRetry;
  return null;
}
function paintCredential() {
  const request = credentialRequest();
  const panel = $('credential-view');
  const key = request ? JSON.stringify([request.workspaceId, request.operationId, request.credentialRef]) : '';
  if (panel.dataset.request !== key) $('password').value = '';
  panel.dataset.request = key;
  panel.hidden = !request;
  if (!request) return;
  const demoPassword = request.origin === new URL(state.config.demoUrl).origin && request.credentialRef === 'demo.password';
  const canContinue = state.demoOperations.has(request.operationId);
  $('credential-title').textContent = demoPassword ? t("Password needed") : t("Credential needed");
  $('credential-ref').textContent = request.credentialRef;
  $('credential-origin').textContent = request.origin;
  $('credential-label').textContent = demoPassword ? t("Password") : t("Credential value");
  $('insert-password').hidden = !demoPassword;
  $('submit-credential').textContent = canContinue ? t("Supply and continue") : t("Bind credential");
}
function paint() {
  paintRail();
  const w = active();
  $('new-view').hidden = Boolean(w);
  $('active-view').hidden = !w;
  if (!w) return;
  if (!w.pages.some(p => p.pageId === state.page)) {
    const fallback = w.pages.at(-1)?.pageId || '';
    if (state.page !== fallback) clearObservation();
    state.page = fallback;
  }
  const mode = currentPage()?.mode ?? w.mode;
  $('workspace-name').textContent = w.name || t("Workspace");
  $('wid').title = w.workspaceId;
  $('mode').textContent = labels[mode] || mode;
  const a = w.activity || {};
  $('work-state').textContent = mode === 'human' ? t("Automation paused") :
    mode === 'transferring' ? t("Transferring control…") : a.needsCredential ? t("Waiting for a credential") :
    describe(a.current) || t("Waiting for instructions");
  if (mode === 'agent' && a.queued > 0) $('work-state').textContent = t("{0} · Queued: {1}", $('work-state').textContent, a.queued);
  $('result-text').textContent = describe(a.recent) || t("No completed actions");
  $('take').hidden = mode !== 'agent' || !w.pages.length;
  $('give').hidden = mode !== 'human';
  $('view-controlled').hidden = mode !== 'human' || !w.pages.length;
  $('page-form').hidden = mode !== 'agent';
  $('close-workspace').hidden = mode !== 'agent' || w.pages.some(p => p.mode !== 'agent');
  const pages = $('pages');
  const pageOptions = JSON.stringify(w.pages.map(p => [p.pageId, p.origin]));
  if (pages.dataset.options !== pageOptions) {
    pages.replaceChildren(...w.pages.map((page, i) => {
      const option = document.createElement('option');
      option.value = page.pageId;
      option.textContent = (i + 1) + ' · ' + page.origin;
      return option;
    }));
    pages.dataset.options = pageOptions;
  }
  if (pages.value !== state.page) pages.value = state.page;
  $('wid').textContent = [currentPage()?.origin, t("Pages in workspace: {0}", w.pages.length)].filter(Boolean).join(' · ');
  const isDemo = currentPage()?.origin === new URL(state.config.demoUrl).origin;
  $('login-action').hidden = !isDemo || mode !== 'agent';
  $('demo-details').hidden = !isDemo;
  $('credential-settings').hidden = !state.page || mode !== 'agent';
  $('observe').hidden = !state.page || mode !== 'agent';
  paintCredential();
  if (mode !== 'agent') {
    clearObservation();
    clearSensitiveInputs();
  }
}
function setConnected(connected) {
  $('connection-status').dataset.connected = String(connected);
  $('connection').textContent = connected ? t("Local service connected") : t("Service disconnected");
}
async function refresh() {
  const sequence = ++state.refreshId;
  const selected = state.workspace;
  const rows = await call('listWorkspaces');
  if (sequence !== state.refreshId) return;
  const w = rows.find(row => row.workspaceId === selected);
  let detail = null;
  if (w?.activity?.needsCredential) {
    detail = await call('getWorkspace', { workspaceId: selected });
    if (sequence !== state.refreshId) return;
  }
  state.workspaces = rows.map(row => row.workspaceId === detail?.workspaceId ? detail : row);
  state.detail = detail;
  if (selected && !w) choose('');
  else paint();
  setConnected(true);
}
async function sync() {
  try { await refresh(); } catch { setConnected(false); }
}
function command(id, fn, event = 'click') {
  $(id).addEventListener(event, async e => {
    e.preventDefault();
    const button = event === 'submit' ? e.submitter || $(id).querySelector('button') : $(id);
    if (button.disabled) return;
    button.disabled = true;
    notify('');
    try { await fn(); }
    catch (err) {
      const msg = errorText[err.message] || t("Action did not complete ({0})", err.message);
      notify(msg);
      log(msg);
    } finally {
      button.disabled = false;
      await sync();
    }
  });
}
async function create(name, url) {
  const { workspaceId } = await call('createWorkspace', { name, allowedOrigins: [new URL(url).origin] });
  let page;
  try { page = await call('openPage', { workspaceId, url }); }
  catch (error) {
    await call('closeWorkspace', { workspaceId }).catch(() => {});
    throw error;
  }
  state.workspaces = await call('listWorkspaces');
  choose(workspaceId);
  state.page = page.pageId;
  paint();
  log(t("Opened “{0}”", name));
  return { workspaceId, pageId: page.pageId };
}
async function observe(page, method = 'observe') {
  const snap = await call(method, page);
  if (state.workspace === page.workspaceId && state.page === page.pageId) {
    $('snapshot').textContent = snap.text || (snap.elements || []).map(e => e.role + '  ' + e.name).join('\n') || t("No visible text on this page");
    $('observed-at').textContent = timestamp();
  }
  return snap;
}
async function putCredential(page, credentialRef, value) {
  await call('setCredential', { workspaceId: page.workspaceId, origin: new URL(state.config.demoUrl).origin, credentialRef, value });
}
async function runLogin(page) {
  const snap = await observe(page);
  // A demo document keeps its language if the console switches mid-sign-in.
  const matches = (value, source, exact = true) => ['en','zh-CN'].some(language => {
    const text = globalThis.openBrowserI18n.translate(language, source);
    return exact ? value === text : value.includes(text);
  });
  const authenticated = observation => matches(observation.text, 'My account', false) &&
    observation.elements.some(e => e.role === 'button' && matches(e.name, 'Sign out'));
  if (authenticated(snap)) {
    state.demoRetry = null;
    log(t("Read the signed-in account page"));
    return;
  }
  const find = (role, name) => snap.elements.find(element => element.role === role && matches(element.name, name))?.ref;
  const username = find('textbox', 'Username');
  const password = find('textbox', 'Password');
  const submit = find('button', 'Sign in');
  if (!username || !password || !submit) throw new Error('login_form_changed');
  const request = {
    workspaceId: page.workspaceId, pageId: page.pageId, documentId: snap.documentId,
    controlGeneration: snap.controlGeneration, operationId: crypto.randomUUID(), actions: [
      { kind: 'fillCredential', ref: username, credentialRef: 'demo.username' },
      { kind: 'fillCredential', ref: password, credentialRef: 'demo.password' },
      { kind: 'click', ref: submit },
    ],
  };
  let receipt = await call('act', request);
  state.demoOperations.add(request.operationId);
  const deadline = Date.now() + 35000;
  while (['running', 'queued'].includes(receipt.state)) {
    if (Date.now() > deadline) throw new Error('operation_pending');
    await new Promise(resolve => setTimeout(resolve, 100));
    receipt = await call('getOperation', { workspaceId: page.workspaceId, operationId: request.operationId });
  }
  if (receipt.error === 'credential_required' && receipt.credentialRef === 'demo.password') {
    log(t("Task is waiting for a password"));
    return;
  }
  if (receipt.state !== 'completed') throw new Error(receipt.error || receipt.state);
  const after = await observe(page);
  if (matches(after.text, 'Incorrect username or password', false)) {
    state.demoRetry = { ...page, operationId: request.operationId, credentialRef: 'demo.password', origin: new URL(state.config.demoUrl).origin };
    paint();
    throw new Error('wrong_password');
  }
  if (!authenticated(after))
    throw new Error('account_page_unconfirmed');
  state.demoRetry = null;
  log(t("Signed in and read the account page"));
}
async function demo(withPassword) {
  const page = await create(withPassword ? t("Automatic sign-in") : t("Supply a missing credential"), state.config.demoUrl);
  await putCredential(page, 'demo.username', state.config.username);
  if (withPassword) await putCredential(page, 'demo.password', (await post('/demo-password', {})).password);
  await runLogin(page);
}
function pageHandle() {
  return { workspaceId: state.workspace, pageId: state.page };
}

command('show-new', () => choose(''));
command('new-form', () => create($('name').value.trim() || t("My workspace"), $('url').value), 'submit');
command('demo', () => demo(true));
command('missing', () => demo(false));
command('observe', async () => { await observe(pageHandle(), 'previewPage'); log(t("Read the current page")); });
command('login-action', () => runLogin(pageHandle()));
command('insert-password', async () => { $('password').value = (await post('/demo-password', {})).password; });
command('credential-form', async () => {
  const req = credentialRequest();
  if (!req) throw new Error('credential_request_expired');
  const secret = $('password').value;
  $('password').value = '';
  const latest = await call('getWorkspace', { workspaceId: req.workspaceId });
  const pending = latest.activity.credentialRequest || state.demoRetry;
  if (latest.mode !== 'agent' || !pending || req.operationId !== pending.operationId ||
      req.origin !== pending.origin || req.credentialRef !== pending.credentialRef) {
    throw new Error('credential_request_expired');
  }
  if (latest.activity.credentialRequest) await call('resolveCredential', { ...req, value: secret });
  else if (req === state.demoRetry) await call('setCredential', { ...req, value: secret });
  else throw new Error('credential_request_expired');
  if (state.demoOperations.has(req.operationId)) {
    state.demoRetry = null;
    await runLogin({ workspaceId: req.workspaceId, pageId: req.pageId });
  } else log(t("Credential bound. The agent can observe again and submit the remaining actions."));
}, 'submit');
command('bind-form', async () => {
  const page = currentPage();
  const value = $('bind-value').value;
  $('bind-value').value = '';
  await call('setCredential', { workspaceId: state.workspace, origin: page.origin, credentialRef: $('bind-id').value, value });
  $('credential-settings').open = false;
  log(t("Credential bound to the site in this workspace"));
}, 'submit');
command('take', async () => {
  await call('takeControl', {...pageHandle(), controlGeneration:currentPage()?.controlGeneration});
  clearObservation();
  log(t("You now control this tab"));
});
command('give', async () => {
  await call('returnToAgent', {...pageHandle(), controlGeneration:currentPage()?.controlGeneration});
  clearObservation();
  log(t("Control returned to the agent. Observe the page again."));
});
command('view-controlled', async () => {
  await call('showPage', pageHandle());
  log(t("Displayed the controlled page"));
});
command('close-workspace', async () => {
  await call('closeWorkspace', { workspaceId: state.workspace });
  if (state.demoRetry?.workspaceId === state.workspace) state.demoRetry = null;
  choose('');
  log(t("Workspace closed"));
});
command('page-form', async () => {
  const page = await call('openPage', { workspaceId: state.workspace, url: $('address').value });
  state.page = page.pageId;
  $('address').value = '';
  clearObservation();
  log(t("Opened a new page"));
}, 'submit');
command('reveal', async () => {
  const showing = Boolean($('demo-secret').textContent);
  $('demo-secret').textContent = showing ? '' : (await post('/demo-password', {})).password;
  $('reveal').textContent = showing ? t("Show password") : t("Hide password");
});
$('pages').onchange = () => { state.page = $('pages').value; clearObservation(); paint(); };

(async () => {
  const key = location.hash.slice(1);
  if (key) {
    history.replaceState(null, '', location.pathname);
    state.access = (await post('/pair', { key })).access;
    sessionStorage.setItem('open-browser.studio', state.access);
  } else state.access = sessionStorage.getItem('open-browser.studio') || '';
  state.config = await post('/config', {});
  updateLanguage(state.config.language);
  $('demo-user').textContent = state.config.username;
  $('url').value = state.config.demoUrl;
  state.workspace = sessionStorage.getItem('open-browser.selection') || '';
  await refresh();
  if (!state.workspace && !sessionStorage.getItem('open-browser.selection') &&
      state.workspaces.length && !state.entered) {
    const first = groups().flatMap(g => state.workspaces.filter(w => groupOf(w) === g.id))[0];
    choose(first.workspaceId);
    await refresh();
  }
  setInterval(() => { if (!document.hidden) sync(); }, 900);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
})().catch(error => {
  $('connection').textContent = t("Disconnected");
  notify(errorText[error.message] || t("Could not connect to the local console. Restart Open Browser."));
  document.querySelectorAll('button,input,select').forEach(el => el.disabled = true);
});
