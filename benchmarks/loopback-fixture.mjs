// Chromium treats a CDP-fulfilled document as a public network source.
// Grant only the disposable local fixture permission to reach loopback.
// Workspace origin checks are still enforced independently.
export async function allowFixtureLoopback(context, origin) {
  if (new URL(origin).hostname !== '127.0.0.1') throw Error('Expected loopback fixture');
  const protocol = await context.browser().newBrowserCDPSession();
  try {
    for (const name of ['local-network-access', 'loopback-network']) {
      await protocol.send('Browser.setPermission', {
        permission: {name}, setting: 'granted', origin, browserContextId: context.browserContextId,
      });
    }
  } finally { await protocol.detach(); }
}
