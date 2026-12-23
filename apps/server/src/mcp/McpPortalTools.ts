import { T3_MCP_PORTAL_PROXY_TOOLS } from "@t3tools/provider-core/server/mcpSession";

export const TOOL_SEARCH_DESCRIPTION =
  "Find T3 and connected MCP tools by server, name, or purpose. Use the returned name and inputSchema with tool_call or code_mode. Connected names are server.tool. Search an exact name for a large schema. Try threads, projects, preview, device, schedule_task, pull requests, issues, attachments, plugins, or environment links.";

export const PORTAL_CALL_TOOL = {
  name: "tool_call",
  description:
    "Call one tool by exact name from tool_search. Preserves images and structured MCP results.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact tool name, including any server prefix." },
      arguments: { type: "object", description: "Arguments matching the tool's inputSchema." },
    },
    required: ["name"],
  },
} as const;

export const CODE_MODE_TOOL = {
  name: "code_mode",
  description:
    "Run an isolated async JavaScript body. Use await call(name, args) for MCP results and return a JSON value. No network, files, imports or ambient credentials. Up to 16 calls and 256 KiB per result. Use direct tools for waits, delegation and secrets. Use tool_call for actions needing approval.",
  inputSchema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description:
          "Async function body, e.g. return (await call('docs.search', {query: 'setup'})).content",
      },
    },
    required: ["code"],
  },
} as const;

export const CODE_MODE_DIRECT_ONLY: ReadonlySet<string> = new Set([
  "delegate_task",
  "t3_thread_wait",
  "t3_background_wait",
  "request_secret",
  "pull_request_create",
  "t3_environment_update",
  "t3_environment_preferences_update",
  "t3_mcp_server_update",
  "t3_portal_tool_update",
  "t3_portal_connection_update",
  "t3_rex",
  "t3_linked_mcp",
  ...T3_MCP_PORTAL_PROXY_TOOLS,
]);
