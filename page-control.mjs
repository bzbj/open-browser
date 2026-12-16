// A workspace-wide stop (shutdown, guard failure or explicit task handoff)
// always overrides an individual page lease.
export function pageControl(ws, tab) {
  return ws.mode === 'agent' && tab?.controlState ? tab.controlState : ws;
}

// Single-page clients also read the workspace summary. Once there are siblings,
// only the page records can describe who controls each tab.
export function workspaceControl(ws) {
  return ws.pages.size === 1 ? pageControl(ws, ws.pages.values().next().value) : ws;
}

export function hasPageTakeover(ws) {
  return [...ws.pages.values()].some(tab => tab.controlState && tab.controlState.mode !== 'agent');
}

// Inherit the initial generation so opening a sibling never invalidates a
// snapshot. Give each active lane its own abort signal before it can queue.
export function ensurePageControl(ws, tab) {
  if (!tab || ws.mode !== 'agent') return ws;
  return tab.controlState ??= {mode:'agent', generation:ws.generation, control:new AbortController()};
}
