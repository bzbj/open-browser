import {NativeCdpPage} from './native-cdp-driver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {launchBrowser} from './control.mjs';
import {BrowserService} from './engine-service.mjs';

test('layered observations separate background context, exact controls, clipping and pixels',async t=>{
  const files = [];
  const server=createServer((req,res)=>{
    const [,kind,file]=req.url.split('/');
    if(file==='sample.csv'){
      files.push(kind);
      return res.writeHead(200,{'content-disposition':'attachment; filename=sample.csv','content-type':'text/csv'}).end('sample,1');
    }
    res.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><title>Reports</title>
      <style>button{width:110px;height:35px}body{overflow:hidden;margin:0}
      section{position:fixed;top:20px;left:200px;width:320px;background:white;z-index:2;
      ${kind==='scroll'?'height:180px;overflow:auto':kind==='clip'?'height:180px;overflow:clip':''}}</style>
      <main><h1>Transaction history</h1><button onclick="window.bg++">Export</button>
      <select aria-label="Format"><option value="csv">CSV</option><option value="xlsx">Excel</option></select>
      <span data-open-browser-private>Secret</span><span inert>Hidden</span><input value="Password">
      ${'<button>Row</button>'.repeat(205)}</main>
      <script>window.bg=0;window.fg=0</script>
      <div style="position:fixed;inset:0;background:#0004"></div>
      <section role="dialog" aria-label="Excel" ${kind==='custom'?'':'aria-modal="true"'}>
        <div style="height:${['scroll','clip','fixed'].includes(kind)?590:70}px">File format</div>
        <button onclick="if(event.isTrusted){window.fg++;location.href='/${kind}/sample.csv'}">Export</button>
      </section>`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await launchBrowser({headless:true}),svc=new BrowserService(browser);
  t.after(async()=>{await svc.shutdown();await browser.close();server.closeAllConnections();server.close();});
  const call=(method,params)=>svc.call(method,params,'test');
  await t.test('pointer anchors without href expose the row action at its own hit target',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'row actions'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/actions'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<div role="gridcell" style="width:300px">
        <a style="cursor:pointer"><span>Fetch</span></a></div>
        <a>Plain</a><a style="cursor:pointer" aria-disabled="true">Inactive</a>
        <a style="cursor:pointer" data-open-browser-private>Private</a>
        <a href="/help">Help</a>`;
      document.querySelector('a').onclick=e=>{if(e.isTrusted)window.fg++};
    });
    const view=await call('observe',handle);
    assert.deepEqual(view.elements.filter(e=>e.role!=='gridcell').map(e=>[e.role,e.name]),
      [['button','Fetch'],['link','Help']]);
    const action=view.elements.find(e=>e.role==='button');
    await call('act',{...handle,documentId:view.documentId,controlGeneration:view.controlGeneration,
      operationId:randomUUID(),actions:[{kind:'click',ref:action.ref}],waitMs:3000});
    await svc.workspaces.get(workspaceId).tail;
    assert.equal(await tab.page.evaluate(()=>window.fg),1);
    await call('closeWorkspace',{workspaceId});
  });
  await t.test('a pointer anchor inside an existing action is not a second button',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'nested actions'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/nested'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<button style="cursor:pointer"><span><a>Export</a></span></button>
        <div role="button" style="cursor:pointer"><a>Save</a></div>
        <button disabled style="cursor:pointer"><a>Disabled</a></button>
        <fieldset disabled><a style="cursor:pointer">Unavailable</a></fieldset>
        <div data-disabled><a style="cursor:pointer">Blocked</a></div>`;
    });
    const locate=name=>call('observe',{...handle,locator:{role:'button',name}});
    for(const name of ['Export','Save']) assert.equal((await locate(name)).match.status,'unique',name);
    for(const name of ['Disabled','Unavailable','Blocked']) assert.equal((await locate(name)).match.status,'missing',name);
    assert.deepEqual((await call('observe',handle)).elements.map(e=>e.name),['Export','Save']);
    await call('closeWorkspace',{workspaceId});
  });
  await t.test('an expanded combobox can open a separate dialog above the current modal',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'picker'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/picker'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<button>Background</button>
        <div role="dialog" aria-modal="true" style="position:fixed;inset:0">
          <input role="combobox" aria-label="Range" aria-expanded="true" aria-controls="picker" aria-haspopup="dialog">
        </div>
        <div role="dialog" id="picker" style="position:absolute;top:90px;left:10px">
          <button>Start date</button><button>End date</button><button>Apply</button></div>
        <div role="dialog" style="position:absolute;top:150px"><button>Unrelated</button></div>`;
      document.querySelector('input').focus();
      document.querySelector('#picker').onclick=e=>{if(e.isTrusted)window.fg++};
    });
    const dates=['Start date','End date','Apply'];
    for(const name of dates){
      assert.deepEqual((await call('observe',handle)).elements.map(e=>e.name),dates);
      const view=await call('observe',{...handle,locator:{role:'button',name}});
      assert.equal(view.match.status,'unique');
      await call('act',{...handle,documentId:view.documentId,controlGeneration:view.controlGeneration,
        operationId:randomUUID(),actions:[{kind:'click',ref:view.elements[0].ref}],waitMs:3000});
      await svc.workspaces.get(workspaceId).tail;
      assert.equal(await tab.page.evaluate(()=>document.activeElement.textContent),name);
    }
    assert.equal(await tab.page.evaluate(()=>window.fg),3);
    await tab.page.evaluate(()=>document.querySelector('#picker + div button').focus());
    assert.deepEqual((await call('observe',handle)).elements.map(e=>e.name),['Range']);
    for(const mode of ['closed','covered','private']){
      await tab.page.evaluate(mode=>{
        const input=document.querySelector('input'),picker=document.querySelector('#picker');
        input.focus();
        input.setAttribute('aria-expanded',String(mode!=='closed'));
        picker.style.zIndex=mode==='covered'?'-1':'1';
        picker.toggleAttribute('data-open-browser-private',mode==='private');
      },mode);
      assert.deepEqual((await call('observe',handle)).elements.map(e=>e.name),['Range']);
      await tab.page.evaluate(()=>document.querySelector('#picker button').focus());
      assert.deepEqual((await call('observe',handle)).elements.map(e=>e.name),['Range']);
    }
    await call('closeWorkspace',{workspaceId});
  });
  await t.test('custom radio groups and calendar dates exclude disabled and adjacent cells',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'calendar'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/calendar'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<div class="ui-radio-group" style="cursor:pointer">
        <span class="ui-radio-button ui-radio-button-checked" value="range">Custom</span></div>
        <table class="ui-picker" style="cursor:pointer"><tr>
        <td title="2026-12-08" class="ui-cell-in-view"><div>8</div></td>
        <td title="2026-12-08">8</td>
        <td title="2026-12-09" class="ui-cell-in-view ui-cell-disabled">9</td>
        </tr></table>`;
    });
    const view=await call('observe',handle);
    assert.deepEqual(view.elements.map(e=>[e.role,e.name]),[['radio','Custom'],['gridcell','2026-12-08']]);
    assert.equal(view.elements[0].checked,true);
    await call('closeWorkspace',{workspaceId});
  });
  await t.test('semantic groups and date grids work without library classes and ignore lookalikes',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'appointment'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/appointment'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<main style="cursor:pointer">
        <div role="radiogroup">
          <div data-value="a" data-state="checked">Morning</div>
          <span aria-checked="false">Evening</span>
          <span data-value="b" data-disabled>Unavailable</span>
          <span role="radio" aria-checked="true">Native role</span>
        </div>
        <div data-value="quantity">Inventory</div>
        <table role="grid"><tr>
          <td data-date="2028-02-29">29</td>
          <td data-date="2027-02-29">29</td>
          <td data-date="2028-03-01" data-outside>1</td>
          <td data-date="2028-02-22">23</td>
          <td data-date="2028-02-21"><button>21</button></td>
        </tr></table>
        <table><tr><td title="2028-02-28">28</td></tr></table>
      </main>`;
    });
    const view=await call('observe',handle);
    assert.deepEqual(view.elements.map(e=>[e.role,e.name,e.checked]),[
      ['radio','Morning',true],['radio','Evening',false],['radio','Native role',true],
      ['gridcell','2028-02-29',undefined],['button','21',undefined]]);
    await call('closeWorkspace',{workspaceId});
  });
  await t.test('collapsed export placeholders do not swallow controls, live modals still isolate them',async()=>{
    const {workspaceId}=await call('createWorkspace',{name:'collapsed'});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/collapsed'});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    await tab.page.evaluate(()=>{
      document.body.innerHTML=`<button title="Download CSV"></button>
        <div role="dialog" aria-modal="true" style="height:0;overflow:hidden">
          <button>Stale</button></div><div role="dialog" aria-modal="true"></div>`;
    });
    const view=await call('observe',{...handle,brief:true});
    assert.ok(!view.foreground);
    assert.ok(view.elements.some(e=>e.name==='Download CSV'));
    await tab.page.evaluate(()=>{
      const panel=document.querySelector('[role=dialog]');
      panel.style.overflow='visible';
    });
    const active=await call('observe',{...handle,brief:true});
    assert.equal(active.foreground.role,'dialog');
    assert.deepEqual(active.elements.map(e=>e.name),['Stale']);
    for (const content of ['  ', '<button hidden>Hidden</button>',
      '<button style="position:absolute;top:5px">Clipped</button>']) {
      await tab.page.evaluate(content=>{
        const panel=document.querySelector('[role=dialog]');
        panel.style='position:relative;height:0;overflow:'+(content.includes('absolute')?'hidden':'visible');
        panel.innerHTML=content;
      },content);
      const next=await call('observe',{...handle,brief:true});
      assert.equal(next.overview.layer,'page',content);
      assert.ok(next.elements.some(e=>e.name==='Download CSV'));
      assert.ok(!next.elements.some(e=>e.name==='Clipped'));
    }
    await call('closeWorkspace',{workspaceId});
  });
  for(const kind of ['visible','custom','scroll','fixed','clip']) await t.test(kind,async sub=>{
    const {workspaceId}=await call('createWorkspace',{name:kind});
    const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port+'/'+kind});
    const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
    // Chromium can resize a new window after the initial document loads.
    // Establish a stable baseline before taking any observation or screenshot.
    let previous, stable = 0;
    for (let attempt=0; attempt<20 && stable<3; attempt++) {
      const size=await tab.page.evaluate(()=>[innerWidth,innerHeight].join('x'));
      stable = size === previous ? stable+1 : 0;
      previous = size;
      if (stable<3) await delay(50);
    }
    assert.equal(stable,3,'initial viewport did not settle');
    const view=await call('observe',{...handle,brief:true});
    assert.equal(view.foreground?.name,'Excel');
    assert.equal(view.elements.length,1);
    assert.equal(view.screenshot,undefined);
    assert.doesNotMatch(JSON.stringify(view),/Transaction history|Secret|Hidden|Password/);
    assert.ok(view.overview.expand.includes('background'));
    const locator={role:'button',name:'Export',within:{role:'dialog',name:'Excel'}};
    const expanded=await call('observe',{...handle,locator,expand:['geometry','background','screenshot']});
    assert.equal(expanded.match.status,'unique');
    assert.match(expanded.background.text,/Transaction history/);
    assert.doesNotMatch(JSON.stringify(expanded.background),/File format|Secret|Hidden|Password|"ref"/);
    assert.equal(expanded.screenshot.documentId,view.documentId);
    assert.equal(expanded.screenshot.mimeType,'image/png');
    const [button]=expanded.elements;
    assert.equal(button.ref,view.elements[0].ref);
    assert.equal(button.geometry.bounds.x,200);
    assert.equal(button.geometry.hit,['visible','custom'].includes(kind));
    assert.equal(button.geometry.scrollable,kind==='scroll');
    const reader=await call('observeReadOnly',{...handle,expand:['background','geometry']});
    assert.equal(reader.elements[0].ref,undefined);
    const {nextCursor}=await call('listEvents',{workspaceId,cursorOnly:true});
    const commands=kind==='clip' ? sub.mock.method(NativeCdpPage.prototype,'send') : null;
    const operationId=randomUUID();
    await call('act',{...handle,documentId:expanded.documentId,controlGeneration:expanded.controlGeneration,
      operationId,actions:[{kind:'click',ref:button.ref}]});
    const r=await call('getOperation',{workspaceId,operationId,waitMs:4000});
    if(kind==='clip') {
      assert.notEqual(r.state,'completed');
      assert.ok(!files.includes(kind));
      assert.ok(!commands.mock.calls.some(c=>c.arguments[0]==='Emulation.setDeviceMetricsOverride'),
        'a clipped button must not resize the viewport');
    }else{
      assert.equal(r.state,'completed',r.error);
      const ev=await call('waitForEvent',{...handle,after:nextCursor,kind:'download',timeoutMs:2500});
      assert.ok(ev.event);
      assert.equal(files.filter(v=>v===kind).length,1);
    }
    await delay(50);
    assert.deepEqual(await tab.page.evaluate(()=>[window.bg,window.fg]),[0,kind==='clip'?0:1]);
    assert.equal(await tab.page.evaluate(()=>innerHeight),view.overview.viewport.height);
    if(kind==='visible') {
      await tab.page.evaluate(()=>{
        document.querySelector('section').remove();
        document.querySelector('body > div').remove();
      });
      const brief=await call('observe',{...handle,brief:true});
      assert.equal(brief.elements.length,12);
      assert.deepEqual(brief.overview.headings,['Transaction history']);
      assert.ok(brief.text.length<=480 && brief.nextCursor);
      assert.ok(brief.overview.expand.includes('options'));
      assert.equal(brief.elements.find(el=>el.role==='combobox').options,undefined);
      const formats=await call('observe',{...handle,brief:true,name:'Format',expand:['options']});
      assert.deepEqual(formats.elements[0].options.map(o=>o.value),['csv','xlsx']);
      const visual=svc.visual;
      visual.enabled=false;
      try {
        const fallback=await call('observe',{...handle,brief:true,expand:['screenshot']});
        assert.equal(fallback.screenshotError,'visual_disabled');
        assert.equal(fallback.overview.expand.includes('screenshot'),false);
        assert.equal(fallback.elements.length,12);
      } finally {visual.enabled=true;}
      assert.equal(brief.overview.layer,'page');
      assert.equal(brief.overview.expand.includes('background'),false);
      assert.equal((await call('observe',{...handle,cursor:brief.nextCursor})).elements.length,12);
      assert.equal((await call('observe',handle)).elements.length,180);
      await assert.rejects(call('observe',{...handle,expand:['other']}),{code:'invalid_params'});
    }
    await call('closeWorkspace',{workspaceId});
  });
});

test('brief observation groups landmarks, preserves every control, scopes deltas and checks new files', async t=>{
  let requests=0;
  const server=createServer((req,res)=>{
    if(req.url==='/report.csv') {
      requests++;
      return res.writeHead(200,{'content-type':'text/csv',
        'content-disposition':'attachment; filename=report.csv'}).end('key,value');
    }
    res.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><title>Accounts</title>
      <section aria-label="History">${Array.from({length:150},(_,i)=>'<button>Row '+i+'</button>').join('')}</section>
      <section aria-label="Billing">
        <button onclick="document.querySelector('[role=status]').textContent='Saved'">Apply</button>
        <button onclick="setTimeout(()=>location.href='/report.csv',300)">Export</button>
        <button>Ignore</button>
      </section>
      <div role="status">Pending</div><section data-open-browser-private aria-label="Private">
        <button>Danger</button><span role="alert">Secret</span></section>`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const browser=await launchBrowser({headless:true}),svc=new BrowserService(browser);
  t.after(async()=>{await svc.shutdown();await browser.close();server.closeAllConnections();server.close();});
  const call=(method,params)=>svc.call(method,params,'owner');
  const {workspaceId}=await call('createWorkspace',{name:'Overview'});
  const handle=await call('open',{workspaceId,url:'http://127.0.0.1:'+server.address().port});
  const first=await call('observe',{...handle,brief:true});
  assert.deepEqual(first.overview.areas,[{name:'History',controls:150},{name:'Billing',controls:3}]);
  assert.deepEqual(first.overview.alerts,['Pending']);
  assert.doesNotMatch(JSON.stringify(first),/Secret|Danger|Private/);
  assert.equal(first.overview.controls,153);
  assert.ok(first.elements.some(el=>el.name==='Export' && el.area==='Billing'));
  const names=[];
  for(let page=first;page;page=page.nextCursor && await call('observe',{...handle,cursor:page.nextCursor})) {
    names.push(...page.elements.map(el=>el.name));
    if(page===first) await svc.workspaces.get(workspaceId).pages.get(handle.pageId).page.evaluate(()=>
      document.querySelectorAll('button')[100].focus());
    assert.ok(names.length<=153);
  }
  assert.equal(new Set(names).size,153);
  const scope={...handle,brief:true,area:'Billing'};
  const billing=await call('observe',scope);
  assert.match(billing.text,/Export/);
  assert.doesNotMatch(billing.text,/Row|Pending/);
  assert.deepEqual(billing.elements.map(el=>el.name),['Apply','Export','Ignore']);
  const {receipt}=await call('act', {observeBefore:true,...scope,operationId:randomUUID(),observeAfter:'delta',waitMs:4000,
    actions:[{kind:'click',ref:billing.elements[0].ref}]});
  assert.equal(receipt.state,'completed',receipt.error);
  assert.deepEqual(receipt.delta.alerts,['Saved']);
  assert.deepEqual(receipt.outcome.after.alerts,['Saved']);
  assert.deepEqual(receipt.delta.added,[]);
  assert.deepEqual(receipt.delta.removed,[]);
  assert.equal(receipt.delta.textChanged,false);
  const stored=svc.store.get('owner',workspaceId,receipt.operationId).receipt;
  assert.deepEqual(stored.outcome.after.alerts,['Saved']);
  const history=await call('exportWorkspaceHistory',{workspaceId});
  assert.doesNotMatch(JSON.stringify(history),/Saved|Pending|Secret/);
  const readonly=await call('observeReadOnly',scope);
  assert.ok(readonly.elements.length===3 && readonly.elements.every(el=>!el.ref));
  await assert.rejects(call('observe',{...scope,frameControls:true}),{code:'invalid_params'});
  await assert.rejects(call('observe',{...scope,area:' '}),{code:'invalid_params'});
  const tab=svc.workspaces.get(workspaceId).pages.get(handle.pageId);
  await tab.page.evaluate(()=>{
    document.querySelector('section').insertAdjacentHTML('beforeend',
      Array.from({length:370},(_,i)=>'<button>Row '+(i+150)+'</button>').join(''));
  });
  let section=await call('observe',{...handle,brief:true,limit:180});
  assert.equal(section.overview.partial,true);
  const all=[];
  while(section) {
    all.push(...section.elements.map(el=>el.name));
    assert.ok(all.length<=523);
    section=section.nextCursor && await call('observe',{...handle,cursor:section.nextCursor});
  }
  assert.equal(new Set(all).size,523);
  await tab.page.evaluate(()=>{
    document.body.insertAdjacentHTML('beforeend',
      '<aside role="dialog" style="position:fixed;top:0;right:0;background:white"><button>Chat</button></aside>'+
      '<output>Pending</output>');
    document.querySelector('[aria-label="Billing"] button').onclick=()=>{
      document.querySelector('output').textContent='Done';
    };
  });
  const panel=await call('observe',{...handle,brief:true});
  assert.equal(panel.overview.layer,'page');
  assert.equal((await call('observe',{...handle,locator:{role:'button',name:'Apply'}})).match.status,'unique');
  await tab.page.evaluate(()=>document.querySelector('section').remove());
  await tab.page.evaluate(()=>document.querySelector('output').before('x'.repeat(620)));
  const short=await call('observe',{...handle,brief:true});
  assert.doesNotMatch(JSON.stringify(short),/x{500}/);
  const operationId=randomUUID();
  await call('act',{...handle,documentId:short.documentId,controlGeneration:short.controlGeneration,operationId,
    actions:[{kind:'click',ref:short.elements.find(el=>el.name==='Apply').ref}],observeAfter:'delta'});
  const update=await call('getOperation',{workspaceId,operationId,waitMs:4000});
  assert.equal(update.delta.textChanged,true);
  assert.match(update.delta.text,/Done/);
  assert.ok(update.delta.text.length<=480);
  const download=async(name,timeoutMs)=>{
    const view=await call('observe',{...handle,locator:{role:'button',name}});
    assert.equal(view.match.status,'unique');
    const operationId=randomUUID();
    await call('act',{...handle,operationId,documentId:view.documentId,controlGeneration:view.controlGeneration,
      actions:[{kind:'click',ref:view.elements[0].ref},{kind:'wait',download:{state:'kept',filename:'report.csv'},timeoutMs}]});
    return call('getOperation',{workspaceId,operationId,waitMs:Math.max(5000,timeoutMs+2000)});
  };
  // Include background timer throttling and OS file finalization in the
  // positive case. Keep the short negative wait and verify only one export.
  const ok=await download('Export',8000);
  assert.equal(requests,1);
  assert.equal(ok.state,'completed',JSON.stringify({error:ok.error,
    downloads:(await call('listDownloads',{workspaceId})).map(({filename,state})=>({filename,state}))}));
  assert.deepEqual(svc.store.get('owner',workspaceId,ok.operationId).receipt.download,ok.download);
  assert.equal(ok.download.state,'kept');
  const chunk=await call('readOutput',{workspaceId,outputId:ok.download.outputId});
  assert.equal(Buffer.from(chunk.data,'base64').toString(),'key,value');
  const missing=await download('Ignore',120);
  assert.equal(missing.error,'wait_timeout');
  assert.equal(missing.download,undefined);
  assert.equal((await call('listDownloads',{workspaceId})).length,1);
  await call('closeWorkspace',{workspaceId});
});
