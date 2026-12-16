import { t } from "./i18n.mjs";
import { Agent } from 'node:http';
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { checkAgentRequest, validator } from './contract-validation.mjs';
import { OpenBrowserClient, OpenBrowserError, validateTaskName } from './sdk.mjs';
import { tools, resolveTool } from './api-contract.mjs';
import { errorEnvelope } from './error-envelope.mjs';

const {version} = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const text = value => ({ type:'text', text:JSON.stringify(value) });

export function createMcpServer() {
  const server = new Server({ name: 'open-browser', version }, {
    capabilities: { tools: {} }, jsonSchemaValidator: validator,
    instructions: t("Call open, observe and act directly. For grouped tools send {method,params} or {method,describe:true}. After act, check the receipt and site result. Poll activity.getOperation only for pending or uncertain outcomes. ") + t("Open Browser controls its own Chromium through a local native CDP service. Use workspace with getWorkspace to list tasks or read one by ID. Use open for a URL or workspace with listOrdinaryTabs and moveTabToWorkspace for an existing desktop page. Use only the returned page handles. Verify uncertain actions before retrying."),
  });
  let api;
  server.onclose = () => { api?.close(); api = undefined; };
  server.setRequestHandler(ListToolsRequestSchema, () => ({tools}));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const {name, arguments:input = {}} = params;
    let method;
    try {
      const request = resolveTool(name, input);
      if (request.schema) return {content:[text(request.schema)]};
      method = request.method;
      validateTaskName(method, request.params);
      checkAgentRequest(method, request.params);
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
      const result = await api.call(name, input, {signal});
      if (method === 'observe' && result?.screenshot) {
        const {data,mimeType,...frame}=result.screenshot;
        return {content:[text({...result,screenshot:frame}),{type:'image',mimeType,data}]};
      }
      if (method === 'captureVisual') {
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
