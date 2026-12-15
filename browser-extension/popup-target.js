// The durable page index may be published before the per-tab badge.
export async function popupTarget(store, tabId) {
  const key = 'tab:' + tabId;
  const mapping = (await store.get(key))[key];
  if (mapping) return mapping;
  for (const [name, value] of Object.entries(await store.get(null))) {
    if (name.startsWith('page:') && value?.tabId === tabId) {
      const [, workspaceId, pageId] = name.split(':');
      return {workspaceId, pageId};
    }
  }
}
