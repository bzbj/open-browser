#!/usr/bin/env node
import { t } from "./i18n.mjs";
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from './mcp-server.mjs';
import { readBodyText } from './request-body.mjs';
import { tokenPath } from './paths.mjs';

const host = process.env.OPEN_BROWSER_MCP_HTTP_HOST || '127.0.0.1';
const port = Number(process.env.OPEN_BROWSER_MCP_HTTP_PORT || 9239);
if (!['127.0.0.1', '::1'].includes(host)) throw new Error(t("The MCP HTTP server must bind to a loopback address."));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t("Invalid OPEN_BROWSER_MCP_HTTP_PORT."));

async function readToken() {
  const configured = process.env.OPEN_BROWSER_MCP_HTTP_TOKEN?.trim();
  if (configured) return configured;
  try { return (await readFile(tokenPath, 'utf8')).trim(); } catch { return ''; }
}

function reject(res, status, error) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
}

const sessions = new Map();
const server = createServer(async (req, res) => {
  if (req.url !== '/mcp') return res.writeHead(404).end();
  const token = await readToken();
  if (!token || req.headers.authorization !== `Bearer ${token}`) return reject(res, 401, 'unauthorized');
  const sessionId = req.headers['mcp-session-id'];
  let session = sessions.get(sessionId);
  if (!session && (sessionId !== undefined || req.method === 'DELETE')) return res.writeHead(404).end();
  if (req.method === 'DELETE') {
    sessions.delete(sessionId);
    await session.mcp.close().catch(() => {});
    res.writeHead(204).end();
    return;
  }
  if (req.method !== 'POST' && req.method !== 'GET')
    return res.writeHead(405, { allow: 'GET, POST, DELETE' }).end();
  let body;
  if (req.method === 'POST') {
    try {
      const text = await readBodyText(req, 1024 * 1024);
      if (text) body = JSON.parse(text);
    } catch { return reject(res, 400, 'invalid_json'); }
  }
  if (!session) {
    if (req.method !== 'POST' || !isInitializeRequest(body)) return reject(res, 400, 'initialize_required');
    const mcp = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { sessions.set(id, session); },
    });
    session = { mcp, transport };
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await mcp.connect(transport);
  }
  try {
    await session.transport.handleRequest(req, res, body);
  } catch (error) {
    if (!res.headersSent) reject(res, 500, 'mcp_server_error');
  }
});

server.listen(port, host, () => console.error(`open-browser MCP HTTP listening on http://${host}:${port}/mcp`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  server.close();
  void Promise.allSettled([...sessions.values()].map(session => session.mcp.close()))
    .finally(() => { server.closeAllConnections(); });
});
