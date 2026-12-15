import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './paths.mjs';
import { outputLimits } from './output-store.mjs';

function fail(code) { throw Object.assign(new Error(code), {code}); }

function safeName(value) {
  const leaf = value.split(/[\\/]/).at(-1).replace(/[<>:"|?*\p{Cc}\p{Bidi_Control}]/gu,'_').replace(/^[. ]+|[. ]+$/g,'');
  if (!leaf || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(leaf)) return 'download';
  let name = '';
  for (const char of leaf) {
    if (Buffer.byteLength(name + char) > 180) break;
    name += char;
  }
  return name;
}

const mimeByExtension = Object.freeze({
  '.pdf': 'application/pdf', '.json': 'application/json', '.csv': 'text/csv',
  '.txt': 'text/plain', '.html': 'text/html', '.htm': 'text/html',
  '.xml': 'application/xml', '.zip': 'application/zip', '.gz': 'application/gzip',
});
function mimeTypeFor(filename) {
  return mimeByExtension[path.extname(filename).toLowerCase()] || 'application/octet-stream';
}

async function discard(artifact) {
  await artifact.cancel().catch(() => {});
  // Chromium removes incomplete files on cancellation. Completed artifacts
  // are retained only through the explicit delivery path below.
  if (!await artifact.failure()) await artifact.delete();
}

async function removeNativeFile(filePath) {
  if (!filePath) return;
  const pathName = String(filePath);
  const candidates = new Set([pathName, pathName + '.crdownload']);
  if (pathName.endsWith('.crdownload')) candidates.add(pathName.slice(0, -'.crdownload'.length));
  await Promise.all([...candidates].map(candidate => rm(candidate, {force:true}).catch(() => {})));
}

export class WorkspaceDownloads {
  constructor(ws, outputs, { onRejected, onKept } = {}) {
    this.workspace = ws;
    this.entries = new Map();
    this.rejectedNativeIds = new Set();
    this.rejectedNativeFiles = new Set();
    this.closed = false;
    this.outputs = outputs;
    this.onRejected = onRejected;
    this.onKept = onKept;
    if (!this.outputs) throw new Error('output_store_required');
  }

  #begin(pageId, rawUrl, suggestedName, discardFile) {
    const ws = this.workspace;
    const url = URL.parse(rawUrl);
    const origin = url && ['http:', 'https:', 'blob:'].includes(url.protocol) ? url.origin : null;
    const closed = this.closed || ws.finishing || ws.mode === 'closed' || this.entries.size >= 128;
    if (closed || !origin || !(ws.origins.has(origin) || ws.downloadOrigins?.has(origin))) {
      discardFile();
      if (!closed) this.onRejected?.({pageId, resourceId:randomUUID(), origin:origin || 'null', reason:'origin_denied'});
      return;
    }
    const filename = safeName(suggestedName() || 'download');
    return {downloadId:randomUUID(), workspaceId:ws.id, pageId, filename, mimeType:mimeTypeFor(filename), state:'receiving'};
  }

  receive(pageId, artifact) {
    const info = this.#begin(pageId, artifact.url(), () => artifact.suggestedFilename(),
      () => void discard(artifact).catch(() => {}));
    if (!info) return;
    const {downloadId} = info;
    const entry = { info, artifact, auto:this.workspace.mode==='agent' };
    this.entries.set(downloadId, entry);
    entry.settled = artifact.failure().then(async failure => {
      if (info.state === 'receiving') {
        info.state = failure ? 'failed' : 'ready';
        if (!failure) this.deliver(entry);
        if (failure) info.error = 'download_failed';
        if (!failure) info.bytes = await artifact.path().then(file => stat(file).then(result => result.size)).catch(() => undefined);
      }
    }, () => { if (info.state === 'receiving') info.state = 'failed'; });
    return downloadId;
  }

  receiveNative(pageId, item) {
    if (!item) return;
    const nativeId = String(item.id || item.guid || '');
    const info = this.#begin(pageId, item.url, () => item.suggestedFilename, () => {
      if (nativeId) {
        if (this.rejectedNativeIds.size >= 128) this.rejectedNativeIds.delete(this.rejectedNativeIds.values().next().value);
        this.rejectedNativeIds.add(nativeId);
      }
      // Cancel and remove rejected native downloads immediately so disallowed
      // attachments cannot remain staged in the workspace download directory.
      void Promise.resolve(item?.cancel?.()).catch(() => {});
      if (item?.filePath) {
        if (this.rejectedNativeFiles.size >= 128) this.rejectedNativeFiles.delete(this.rejectedNativeFiles.values().next().value);
        this.rejectedNativeFiles.add(item.filePath);
        void removeNativeFile(item.filePath);
      }
    });
    if (!info) return;
    const {downloadId} = info;
    const entry = {info, auto:this.workspace.mode==='agent', native:true, nativeItem:{...item}, nativeId:nativeId || downloadId};
    if (item.cancel) entry.nativeItem.cancel = item.cancel.bind(item);
    this.entries.set(downloadId, entry);
    this.nativeById ??= new Map();
    this.nativeById.set(entry.nativeId, entry);
    this.updateNative(entry.nativeId, item);
    return downloadId;
  }

  updateNative(nativeId, item = {}) {
    const id = String(nativeId);
    if (this.rejectedNativeIds.has(id)) {
      if (item?.filePath) {
        if (this.rejectedNativeFiles.size >= 128) this.rejectedNativeFiles.delete(this.rejectedNativeFiles.values().next().value);
        this.rejectedNativeFiles.add(item.filePath);
        void removeNativeFile(item.filePath);
      }
      const state = String(item?.state || '');
      if (['completed', 'canceled', 'cancelled', 'interrupted'].includes(state))
        this.rejectedNativeIds.delete(id);
      return;
    }
    const entry = this.nativeById?.get(id);
    if (!entry || entry.info.state !== 'receiving') return;
    Object.assign(entry.nativeItem, item);
    const state = String(item.state || entry.nativeItem.state || 'receiving');
    if (state === 'completed') {
      entry.info.state = 'ready';
      this.deliver(entry);
      void stat(entry.nativeItem.filePath).then(result => { entry.info.bytes = result.size; }).catch(() => {});
    } else if (state === 'canceled' || state === 'cancelled' || state === 'interrupted') {
      entry.info.state = state === 'interrupted' ? 'failed' : 'cancelled';
      if (state === 'interrupted') entry.info.error = 'download_failed';
    }
    return {...entry.info};
  }

  deliver(entry) {
    if (!entry.auto || this.closed) return;
    void this.keep(entry.info.downloadId).catch(error => {
      entry.info.error = error.code === 'output_too_large' ? error.code : 'delivery_failed';
    });
  }

  list() { return [...this.entries.values()].map(entry => ({...entry.info})); }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) fail('download_not_found');
    return entry;
  }

  async cancel(id) {
    const entry = this.get(id);
    if (entry.saving || entry.info.state === 'kept') fail('download_already_kept');
    entry.info.state = 'cancelled';
    if (entry.native) {
      await Promise.resolve(entry.nativeItem.cancel?.()).catch(() => {});
      if (entry.nativeItem.filePath) await rm(entry.nativeItem.filePath, {force:true}).catch(() => {});
    } else {
      entry.discarded ??= discard(entry.artifact);
      await entry.discarded;
    }
    return {...entry.info};
  }

  async keep(id) {
    const entry = this.get(id);
    if (entry.saving) return entry.saving;
    if (entry.info.state !== 'ready' || (entry.native && !entry.nativeItem.filePath)) fail('download_not_ready');
    const directory = path.join(stateDir,'open-browser-deliveries',this.workspace.id,id);
    const destination = path.join(directory,entry.info.filename);
    entry.info.state = 'saving';
    delete entry.info.error;
    entry.saving = (async () => {
      const partial = path.join(directory,'.' + randomUUID() + '.part');
      let savedFile = partial;
      try {
        await mkdir(directory,{recursive:true, mode:0o700});
        if (entry.native) {
          if ((await stat(entry.nativeItem.filePath)).size > outputLimits.maxOutputBytes) fail('output_too_large');
          await copyFile(entry.nativeItem.filePath, partial);
        }
        else await entry.artifact.saveAs(partial);
        await chmod(partial,0o600);
        await rename(partial, destination);
        savedFile = destination;
        const output = await this.outputs.publishFile(this.workspace.id, destination, entry.info.filename, entry.info.mimeType);
        entry.info.bytes = output.parts[0].bytes;
        entry.info.outputId = output.id;
        entry.info.state = 'kept';
        this.onKept?.(id,output.id);
        return {download:{...entry.info},path:destination,output};
      } catch (error) {
        try { await rm(savedFile,{force:true}); }
        finally { entry.saving = undefined; entry.info.state = 'ready'; }
        throw error;
      }
    })();
    return entry.saving;
  }

  listOutputs() { return this.outputs.list(this.workspace.id); }

  readOutput(outputId, params) { return this.outputs.read(this.workspace.id, outputId, params); }

  async close() {
    this.closed = true;
    await Promise.all([...this.entries.values()].map(async entry => {
      await entry.saving?.catch(() => {});
      if (entry.native) {
        if (entry.nativeItem.filePath)
          await removeNativeFile(entry.nativeItem.filePath);
      } else {
        await (entry.discarded || discard(entry.artifact));
        await entry.settled;
      }
    }));
    await Promise.all([...this.rejectedNativeFiles].map(file => removeNativeFile(file)));
    this.entries.clear();
    this.nativeById?.clear();
    this.rejectedNativeIds.clear();
    this.rejectedNativeFiles.clear();
    // Native CDP downloads are staged under a workspace-private directory.
    // Remove the directory after records are settled so completed artifacts
    // cannot outlive the workspace or leak across profile restarts.
    await rm(path.join(stateDir, 'open-browser-downloads', this.workspace.id), {recursive: true, force: true}).catch(() => {});
  }
}
