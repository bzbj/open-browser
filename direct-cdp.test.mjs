import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectCdpConnection, CdpAbortError, CdpError, CdpTimeoutError } from './direct-cdp.mjs';

class FakeSocket {
  static OPEN = 1;
  constructor() { this.readyState = 0; this.sent = []; FakeSocket.current = this; }
  addEventListener(name, callback) { this[`_${name}`] = callback; }
  send(payload) { this.sent.push(JSON.parse(payload)); }
  close(code = 1000) { this.readyState = 3; this._close?.({code}); }
  open() { this.readyState = 1; this._open?.(); }
  reply(message) { this._message?.({data: JSON.stringify(message)}); }
}

test('direct CDP multiplexes commands and emits session events', async () => {
  const client = new DirectCdpConnection({endpoint:'ws://test', WebSocket:FakeSocket});
  const connected = client.connect();
  FakeSocket.current.open();
  await connected;
  const request = client.send('Runtime.evaluate', {expression:'1+1'}, {sessionId:'s1'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(FakeSocket.current.sent[0], {id:1, method:'Runtime.evaluate', params:{expression:'1+1'}, sessionId:'s1'});
  const events = [];
  client.on('event', event => events.push(event));
  FakeSocket.current.reply({method:'Runtime.consoleAPICalled',params:{type:'log'},sessionId:'s1'});
  FakeSocket.current.reply({id:1,result:{result:{value:2}}});
  assert.deepEqual(await request, {result:{value:2}});
  assert.equal(events[0].sessionId, 's1');
});

test('CDP errors preserve code and method', async () => {
  const client = new DirectCdpConnection({endpoint:'ws://test', WebSocket:FakeSocket});
  const opening = client.connect(); FakeSocket.current.open(); await opening;
  const request = client.send('Page.navigate', {url:'https://example.test'});
  await new Promise(resolve => setImmediate(resolve));
  FakeSocket.current.reply({id:1,error:{code:-32000,message:'blocked',data:{reason:'x'}}});
  await assert.rejects(request, error => error instanceof CdpError && error.code === -32000 && error.method === 'Page.navigate');
});

test('abort and timeout do not leave pending requests', async () => {
  const client = new DirectCdpConnection({endpoint:'ws://test', WebSocket:FakeSocket, timeoutMs:15});
  const opening = client.connect(); FakeSocket.current.open(); await opening;
  const controller = new AbortController();
  const aborted = client.send('Runtime.evaluate', {}, {signal:controller.signal});
  controller.abort();
  await assert.rejects(aborted, error => error instanceof CdpAbortError);
  await assert.rejects(client.send('Runtime.evaluate'), error => error instanceof CdpTimeoutError);
  await client.close();
});


test('a stalled CDP handshake expires and late events cannot close the replacement', async () => {
  const client = new DirectCdpConnection({endpoint:'ws://test', WebSocket:FakeSocket, timeoutMs:30});
  const opening = client.connect(), stale = FakeSocket.current;
  const deadline = AbortSignal.timeout(400);
  const watchdog = setTimeout(()=>stale.close(),500);
  try {
    await assert.rejects(opening, {name:'CdpTimeoutError',method:'connect'});
    assert.equal(deadline.aborted,false);
    const reconnect = client.connect(), live = FakeSocket.current;
    live.open();
    await reconnect;
    const pending = client.send('Browser.getVersion');
    await new Promise(resolve=>setImmediate(resolve));
    stale.reply({id:live.sent[0].id,result:{product:'stale'}});
    stale.close();
    live.reply({id:live.sent[0].id,result:{product:'live'}});
    assert.equal((await pending).product,'live');
    assert.ok(client.connected);
  } finally {
    clearTimeout(watchdog);
    await client.close();
  }
});

test('closing a half-open socket settles connect even without a transport close event', async () => {
  class SilentSocket extends FakeSocket { close() { this.readyState=3; } }
  const client=new DirectCdpConnection({endpoint:'ws://test', WebSocket:SilentSocket, timeoutMs:50});
  const opening=client.connect();
  const outcome=Promise.race([opening.then(()=> 'opened',()=> 'closed'),
    new Promise(resolve=>setTimeout(()=>resolve('stalled'),100))]);
  await client.close();
  assert.equal(await outcome,'closed');
});
