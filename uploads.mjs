import { pageControl } from './page-control.mjs';
import {randomUUID} from 'node:crypto';

const maxFileBytes = 8 * 1024 * 1024;
function fail(code) { throw Object.assign(new Error(code), {code}); }

// A grant holds a snapshot of file bytes, never a path on the host.
export class UploadGrants {
  constructor() { this.entries = new Map(); }
  remove(id) { this.entries.delete(id); }
  clear() { this.entries.clear(); }
  list() { return [...this.entries.values()].map(entry=>entry.info); }
  async prepare(ws,tab,params) {
    if (params.outputId === undefined) return this.grant(ws,tab,params);
    if (params.data !== undefined || params.name !== undefined || params.mimeType !== undefined) fail('invalid_params');
    // Use the workspace output store. Never read a path supplied by the caller.
    let offset=0, part;
    const chunks=[];
    do {
      const chunk=await ws.downloads.readOutput(params.outputId,{offset});
      part=chunk.part;
      if (part.bytes>maxFileBytes) fail('file_budget');
      chunks.push(Buffer.from(chunk.data,'base64'));
      offset=chunk.nextOffset;
    } while (offset !== null);
    if (ws.pages.get(tab.id)!==tab || tab.page.isClosed() || ws.finishing) fail('stale_control');
    return this.grant(ws,tab,{...params,name:part.name,mimeType:part.mimeType,data:Buffer.concat(chunks).toString('base64')});
  }
  grant(ws,tab,params) {
    const {name,mimeType='',data,origin,documentId,controlGeneration} = params;
    if (pageControl(ws, tab).mode !== 'agent' || pageControl(ws, tab).generation !== controlGeneration || tab.documentId !== documentId)
      fail('stale_control');
    if (!ws.origins.has(origin) || URL.parse(tab.page.url())?.origin !== origin) fail('origin_denied');
    if (typeof data !== 'string' || data.length > 4*Math.ceil(maxFileBytes/3) ||
        typeof name !== 'string' || !name.length || name.length>180 || /[\/\\\p{Cc}]/u.test(name) ||
        name === '.' || name === '..' || typeof mimeType !== 'string' || mimeType.length>128) fail('invalid_file');
    const buffer=Buffer.from(data,'base64');
    if (buffer.length > maxFileBytes || buffer.toString('base64') !== data) fail('invalid_file');
    if (this.entries.size>=128 || this.list().reduce((n,e)=>n+e.size,buffer.length)>8*maxFileBytes) fail('file_budget');
    const fileId=randomUUID();
    const info={fileId,origin,name,size:buffer.length};
    this.entries.set(fileId,{info,payload:{name,mimeType,buffer}});
    return info;
  }
  get(ws,tab,id) {
    const entry=this.entries.get(id);
    if (!entry || !ws.origins.has(entry.info.origin) ||
        entry.info.origin!==URL.parse(tab.page.url())?.origin || pageControl(ws, tab).mode!=='agent') fail('file_grant_invalid');
    return entry;
  }
}
