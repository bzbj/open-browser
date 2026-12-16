// One capability source for server-side guards and the packaged desktop host.
// Browser-extension/worker.js mirrors the generated desktop list because MV3
// service workers cannot import the Node ESM runtime.
export const readCapabilities = Object.freeze([
  'getWorkspace', 'getOperation', 'getRecoverySummary',
  'previewFinish', 'listOperations', 'listEvents', 'exportWorkspaceHistory', 'waitForEvent',
  'listDownloads', 'listConsole', 'listOutputs', 'readOutput', 'observe', 'captureVisual',
]);

export const desktopCapabilities = Object.freeze([
  'offerCurrentTab', 'listUploads', 'grantUpload', 'revokeUpload', 'respondDialog',
  'listDownloads', 'listConsole', 'cancelDownload', 'keepDownload', 'visualStatus',
  'getWorkspace', 'takeControl',
  'returnToAgent', 'resolveCredential', 'grantOrigin', 'finishWorkspace',
  'listOperations', 'listEvents', 'exportWorkspaceHistory', 'listAgentHistory', 'closeWorkspace', 'showPage',
]);
