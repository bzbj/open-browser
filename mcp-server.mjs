import { t } from "./i18n.mjs";
import { Agent } from 'node:http';
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { checkAgentRequest, validator } from './contract-validation.mjs';
import { OpenBrowserClient, OpenBrowserError, validateTaskName } from './sdk.mjs';
import { tools } from './api-contract.mjs';
import { errorEnvelope } from './error-envelope.mjs';

const {version} = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const text = value => ({ type:'text', text:JSON.stringify(value) });

export function createMcpServer() {
  const server = new Server({ name: 'open-browser', version }, {
    capabilities: { tools: {} }, jsonSchemaValidator: validator,
    instructions: t("Open Browser controls its own Chromium through a local native CDP service. Use listWorkspaces to resume a task, open for a specific URL, or listOrdinaryTabs and moveTabToWorkspace for an existing desktop page. Use only the returned page handles. Verify uncertain actions before retrying."),
  });
  let api;
  server.onclose = () => { api?.close(); api = undefined; };
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    let args;
    try {
      const input = params.arguments ?? {};
      validateTaskName(params.name, input);
      args = checkAgentRequest(params.name, input);
    } catch (error) {
      const detail = errorEnvelope(error, 'invalid_params');
      throw new McpError(ErrorCode.InvalidParams, detail.message, {
        code: detail.code, ...(detail.details && { details: detail.details }),
      });
    }
    try {
      if (!api) {
        const client = server.getClientVersion();
        const clientName = client?.title?.trim() || client?.name?.trim() || 'MCP';
        // Bound idle sockets only. A query or cancellation must be able to
        // reach the service while long-running calls hold their connections.
        api = new OpenBrowserClient({
          agent: new Agent({ keepAlive:true, maxFreeSockets:4 }),
          agentName: process.env.OPEN_BROWSER_AGENT_NAME?.trim() || Array.from(clientName).slice(0, 80).join(''),
        });
      }
      const result = params.name === 'capabilities'
        ? await api.capabilities({probeBrowser:args.probeBrowser, signal}) : await api.call(params.name, args, {signal});
      if (params.name === 'observe' && result?.screenshot) {
        const {data,mimeType,...frame}=result.screenshot;
        return {content:[text({...result,screenshot:frame}),{type:'image',mimeType,data}]};
      }
      if (params.name === 'captureVisual') {
        const { data, mimeType, ...geometry } = result;
        return { content: [{ type: 'image', mimeType, data }, text(geometry)] };
      }
      return { content: [text(result)] };
    } catch (error) {
      const detail = error instanceof OpenBrowserError
        ? errorEnvelope(error)
        : { code: 'CLIENT_ERROR', message: t("The local service call failed.") };
      return { isError: true, content: [text(detail)] };
    }
  });
  return server;
}
