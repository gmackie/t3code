import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it.each(["tool_search", "tool_call", "code_mode"])(
    "distinguishes portal %s from native and third-party tools",
    (name) => {
      expect(resolveT3McpToolPresentation(`mcp__t3code_gmacko__${name}`)?.logo).toBe("t3-code");
      expect(resolveT3McpToolPresentation(name)).toBeNull();
      expect(resolveT3McpToolPresentation(`mcp__other__${name}`)).toBeNull();
    },
  );
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(`mcp__t3code-gmacko__${tool}`);
      expect(presentation).not.toBeNull();
      for (const prefix of [
        "mcp__t3code-gmacko__",
        "mcp__t3code_gmacko__",
        "t3code-gmacko.",
        "t3code_gmacko/",
        "t3code-gmacko · ",
        "mcp_t3code-gmacko_",
        "t3code-gmacko-e75fda86f9e9dcb2_",
        "t3code-gmacko-e75fda86f9e9dcb2.",
        "mcp__t3code-gmacko-e75fda86f9e9dcb2__",
        "t3-code-e75fda86f9e9dcb2_",
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
      expect(resolveT3McpToolPresentation(`t3code-gmacko-other_${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("presents only qualified portal calls to known T3 actions as their targets", () => {
    const proxy = "mcp__t3code-gmacko__tool_call";
    const input = { name: "t3_queue", arguments: { action: "list" } };

    expect(resolveT3McpSummaryAction(proxy, input)).toBe("queue-list");
    expect(
      resolveT3McpSummaryAction(proxy, {
        name: "schedule_task",
        arguments: { scheduledTaskId: "task-1" },
      }),
    ).toBe("schedule-update");
    expect(resolveT3McpToolPresentation(proxy, input)).toEqual(
      resolveT3McpToolPresentation("t3_queue", input.arguments),
    );
    expect(resolveT3McpSummaryAction("mcp__other__tool_call", input)).toBeNull();
    for (const name of [
      "docs.t3_queue",
      "mcp__other__t3_queue",
      "code_mode",
      "tool_call",
      "constructor",
    ]) {
      expect(resolveT3McpSummaryAction(proxy, { ...input, name })).toBe("portal");
    }
  });
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
