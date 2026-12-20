import { T3_MCP_PORTAL_PROXY_TOOLS } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Searching by exact name requests just that schema, including larger connected tools.
const MAX_EXACT_SCHEMA_BYTES = 256 * 1024;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    readonly search: (
      query: string,
      connected?: ReadonlyArray<SearchableTool>,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (
  tool: Pick<SearchableTool, "name" | "description">,
  terms: ReadonlyArray<string>,
) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (tools: () => ReadonlyArray<SearchableTool>) =>
  McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")((query, connected = []) =>
      Effect.sync(() => {
        const normalized = query.trim().toLowerCase();
        const terms = normalized.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
        if (
          terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
        ) {
          terms.push("schedule_task");
        }
        const available = [...tools(), ...connected].filter(
          (tool) =>
            !T3_MCP_PORTAL_PROXY_TOOLS.includes(tool.name) &&
            (tool.isEnabled === undefined || tool.isEnabled()),
        );
        const exact =
          available.find((tool) => tool.name === query.trim()) ??
          available.find((tool) => tool.name.toLowerCase() === normalized);
        const found = exact
          ? [exact]
          : available
              .map((tool) => ({ tool, score: score(tool, terms) }))
              .filter((match) => match.score > 0)
              .sort((a, b) => b.score - a.score)
              .slice(0, MAX_RESULTS)
              .map((match) => match.tool);
        const limit = exact ? MAX_EXACT_SCHEMA_BYTES : MAX_PROXY_SCHEMA_BYTES;
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= limit) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= limit) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return results;
      }),
    ),
  });
