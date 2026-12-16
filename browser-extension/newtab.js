import { errorLabel, kinds, modes, phases } from './phase-labels.js';

const { t } = globalThis.openBrowserI18n;

const el = id => document.getElementById(id);
el('app-version').textContent = 'v' + chrome.runtime.getManifest().version_name;
const showLanguage = globalThis.openBrowserI18n.bindLanguageSelect(el('interface-language'),
  preference => call('setInterfaceLanguage', {preference}), notify);

export function updateLanguage(settings) {
  showLanguage(settings);
  void refresh();
}

async function call(method, params = {}) {
  const reply = await chrome.runtime.sendMessage({ method, params });
  if (!reply || reply.error) throw new Error(reply?.error || 'host_unavailable');
  return reply.result;
}

function notify(message) {
  el('notice').textContent = message;
  el('notice').hidden = !message;
  el('notice').classList.toggle('error', Boolean(message));
}

function friendlyError(error) {
  const code = error?.message || '';
  if (code === 'extension_worker_timeout') return t("The extension timed out. Reload it or restart Open Browser.");
  if (code === 'extension_unavailable') return t("The workspace extension is offline. Restart Open Browser.");
  return errorLabel(code) || t("Could not read agent status. Click Refresh to try again.");
}

function stateLabel(workspace) {
  if (workspace.activity?.needsHumanVerification) return t("Human verification required");
  if (workspace.activity?.needsCredential) return t("Waiting for credentials");
  return modes[workspace.mode] || phases[workspace.activity?.current?.phase] || phases[workspace.activity?.phase] || t("Idle");
}

const formatWorkspaceTitle = globalThis.openBrowserWorkspaceTitle;
const needsTaskName = globalThis.openBrowserWorkspaceNeedsName;

function line(text, className = '') {
  const node = document.createElement('span');
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function eventLabel(event) {
  const state = event.state || t("Unknown");
  const steps = Number.isInteger(event.completedSteps) ? t(" · Steps: {0}", event.completedSteps) : '';
  const operation = event.operationId ? ` · ${event.operationId.slice(0, 8)}` : '';
  return `${kinds[event.kind] || event.kind || t("Event")} · ${phases[state] || modes[state] || state}${steps}${operation}`;
}

async function showEvents(workspaceId, host) {
  const timeline = host.querySelector('.timeline');
  if (!timeline) return;
  if (!timeline.hidden) {
    timeline.hidden = true;
    return;
  }
  timeline.hidden = false;
  timeline.replaceChildren(line(t("Loading activity…"), 'detail'));
  try {
    const result = await call('listEvents', { workspaceId, after: 0, limit: 24 });
    const events = result?.events || [];
    timeline.replaceChildren(...(events.length
      ? events.map(event => line(eventLabel(event), 'timeline-row'))
      : [line(t("No redacted events to show."), 'detail')]));
  } catch (error) {
    timeline.replaceChildren(line(friendlyError(error), 'detail'));
  }
}

function recordButton(workspaceId, host) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quiet record-button';
  button.textContent = t("View activity");
  button.onclick = () => void showEvents(workspaceId, host);
  return button;
}

function renderWorkspaces(items) {
  el('workspace-count').textContent = items.length ? t("Workspaces: {0}", items.length) : '';
  el('empty').hidden = items.length > 0;
  el('workspaces').replaceChildren(...items.map(workspace => {
    const card = document.createElement('article');
    card.className = 'card live-card';
    const title = document.createElement('strong');
    title.textContent = formatWorkspaceTitle(workspace);
    const status = line(stateLabel(workspace), 'state');
    const current = workspace.activity?.current;
    const detail = line(current
      ? t("{0} · Steps: {1}/{2}", kinds[current.kind] || current.kind || t("Action"), current.completedSteps || 0, current.totalSteps || 0)
      : t("Pages: {0} · No action in progress", workspace.pages?.length || 0), 'detail');
    const agent = line(workspace.agentName || 'Agent', 'agent-name');
    card.append(title, agent, status, detail);
    if (needsTaskName(workspace)) card.append(line(t("Name this task"), 'name-hint'));
    const timeline = document.createElement('div');
    timeline.className = 'timeline';
    timeline.hidden = true;
    card.append(recordButton(workspace.workspaceId, card), timeline);
    return card;
  }));
}

function operationLabel(operation) {
  if (!operation) return t("No actions recorded");
  const phase = operation.phase || operation.state;
  const progress = operation.totalSteps ? t("Steps: {0}/{1}", operation.completedSteps || 0, operation.totalSteps) : t("Steps: {0}", operation.completedSteps || 0);
  return `${kinds[operation.kind] || operation.kind || t("Action")} · ${phases[phase] || phase} · ${progress}`;
}

function formatTime(value) {
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Intl.DateTimeFormat(globalThis.openBrowserI18n.locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value);
}

function renderHistory(items) {
  el('history-count').textContent = items.length ? t("Records: {0}", items.length) : '';
  el('history-empty').hidden = items.length > 0;
  el('history').replaceChildren(...items.map(item => {
    const row = document.createElement('article');
    row.className = 'history-row';
    const main = document.createElement('div');
    main.append(line(formatWorkspaceTitle(item), 'history-title'), line(operationLabel(item.recentOperation), 'detail'));
    if (needsTaskName(item)) main.append(line(t("Name this task"), 'name-hint'));
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    meta.append(line(phases[item.state] || item.state || t("Completed"), `history-state ${item.state || ''}`));
    const time = formatTime(item.updatedAt || item.createdAt);
    if (time) meta.append(line(time, 'detail'));
    const timeline = document.createElement('div');
    timeline.className = 'timeline';
    timeline.hidden = true;
    const actions = document.createElement('div');
    actions.className = 'history-actions';
    actions.append(recordButton(item.workspaceId, row));
    row.append(main, meta, actions, timeline);
    return row;
  }));
}

async function refresh() {
  try {
    const [workspaces, history] = await Promise.all([
      call('getWorkspace'),
      call('listAgentHistory', { limit: 24 }),
    ]);
    renderWorkspaces(workspaces);
    renderHistory(history);
    el('status').textContent = t("Local service connected");
    notify('');
  } catch (error) {
    el('status').textContent = t("Service disconnected");
    notify(friendlyError(error));
  }
}

el('refresh').onclick = () => void refresh();
el('copy-prompt').onclick = async () => {
  const prompt = el('agent-prompt').value;
  try {
    await navigator.clipboard.writeText(prompt);
  } catch {
    el('agent-prompt').select();
    document.execCommand('copy');
    el('agent-prompt').setSelectionRange(0, 0);
  }
  const button = el('copy-prompt');
  button.textContent = t("Copied");
  setTimeout(() => { button.textContent = t("Copy prompt"); }, 1600);
};
setInterval(() => void refresh(), 5000);
