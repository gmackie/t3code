import type { ErrorEvent, StreamedSpanJSON } from "@sentry/core";
import { describe, expect, it } from "vite-plus/test";

import { redactFramePath, redactSentryText, scrubSentryEvent, scrubSentrySpan } from "./sentry.ts";

describe("redactSentryText", () => {
  it.each([
    ["ENOENT: open '/Users/ada/src/acme/secret.ts'", "ENOENT: open '[path]'"],
    ["spawn C:\\Users\\ada\\bin\\git.exe failed", "spawn [path] failed"],
    ["cd ~/work/acme && make", "cd [path] && make"],
    [
      "GET https://api.github.com/repos/acme/private?token=abc failed",
      "GET https://api.github.com failed",
    ],
    ["fetch https://user:pw@example.com/x", "fetch https://example.com"],
    ["Authorization: Bearer abcdefgh12345678", "Authorization: Bearer [redacted]"],
    ["key sk-ant-api03-abcdefghijklmnopqrstuv rejected", "key [redacted] rejected"],
    ["ghp_abcdefghijklmnopqrstuvwxyz0123456789 expired", "[redacted] expired"],
    ["mail ada@example.com", "mail [email]"],
    ["ANTHROPIC_API_KEY=sk-live", "ANTHROPIC_API_KEY=[redacted]"],
    ["blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9w", "blob [redacted]"],
  ])("redacts %j", (input, expected) => {
    expect(redactSentryText(input)).toBe(expected);
  });

  it("keeps identifiers and short route names", () => {
    const text = "thread 8f14e45f-ceea-467e-a2a2-3f6d9f5c3b21 failed in tools/call on /mcp";
    expect(redactSentryText(text)).toBe(text);
  });

  it("caps long messages", () => {
    expect(redactSentryText("x ".repeat(2_000)).length).toBeLessThan(1_010);
  });
});

describe("redactFramePath", () => {
  it.each([
    ["/Users/ada/.npm/_npx/1/node_modules/t3/dist/bin.mjs", "node_modules/t3/dist/bin.mjs"],
    [
      "/Applications/T3 Code.app/Contents/Resources/app.asar/dist-electron/main.cjs",
      "app.asar/dist-electron/main.cjs",
    ],
    ["/home/ada/t3code/apps/server/src/ws.ts", "apps/server/src/ws.ts"],
    ["https://app.t3.codes/assets/index-abc.js?v=1", "/assets/index-abc.js"],
    ["node:internal/process/task_queues", "node:internal/process/task_queues"],
    ["/Users/ada/secret-project/tool.js", "tool.js"],
  ])("normalizes %j", (input, expected) => {
    expect(redactFramePath(input)).toBe(expected);
  });
});

describe("scrubSentrySpan", () => {
  it("keeps correlation ids, AI conventions and numbers but drops other strings", () => {
    const span: StreamedSpanJSON = {
      span_id: "a",
      trace_id: "b",
      start_timestamp: 1,
      status: "ok",
      is_segment: true,
      name: "execute_tool command_execution",
      attributes: {
        "sentry.op": "gen_ai.execute_tool",
        t3_thread_id: "thread-1",
        t3_run_id: "run-1",
        "gen_ai.tool.name": "command_execution",
        "gen_ai.usage.input_tokens": 12,
        "gen_ai.response.time_to_first_chunk": { value: 0.5, unit: "second" },
        "server.address": "adas-macbook",
        "orchestration_v2.thread_title": "Fix login for Acme",
        "code.stacktrace": "at /Users/ada/x.ts:1",
        "mcp.request.argument.path": "/Users/ada/secret.ts",
        "gen_ai.input.messages": '[{"role":"user"}]',
      },
      links: [{ trace_id: "c", span_id: "d", attributes: { cwd: "/Users/ada" } }],
    };
    const scrubbed = scrubSentrySpan(span);
    expect(scrubbed.attributes).toEqual({
      "sentry.op": "gen_ai.execute_tool",
      t3_thread_id: "thread-1",
      t3_run_id: "run-1",
      "gen_ai.tool.name": "command_execution",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.response.time_to_first_chunk": { value: 0.5, unit: "second" },
    });
    expect(scrubbed.links).toEqual([{ trace_id: "c", span_id: "d" }]);
  });
});

describe("scrubSentryEvent", () => {
  it("drops request, user, host, breadcrumbs, extras and unlisted context", () => {
    const event: ErrorEvent = {
      type: undefined,
      event_id: "1",
      server_name: "adas-macbook",
      user: { id: "ada", ip_address: "10.0.0.2" },
      request: { url: "http://localhost/x", headers: { cookie: "s=1" } },
      breadcrumbs: [{ message: "console.log prompt text" }],
      extra: { prompt: "secret" },
      tags: { t3_thread_id: "thread-1", cwd: "/Users/ada/acme" },
      contexts: { os: { name: "macOS" }, culture: { timezone: "Europe/Paris" } },
      exception: {
        values: [
          {
            type: "Error",
            value: "ENOENT: open '/Users/ada/acme/.env'",
            stacktrace: {
              frames: [
                {
                  filename: "/Users/ada/t3code/apps/server/src/ws.ts",
                  lineno: 3,
                  context_line: "const secret = readSecret()",
                  vars: { token: "abc" },
                },
              ],
            },
          },
        ],
      },
    };
    expect(scrubSentryEvent(event)).toEqual({
      type: undefined,
      event_id: "1",
      tags: { t3_thread_id: "thread-1" },
      contexts: { os: { name: "macOS" } },
      exception: {
        values: [
          {
            type: "Error",
            value: "ENOENT: open '[path]'",
            stacktrace: { frames: [{ filename: "apps/server/src/ws.ts", lineno: 3 }] },
          },
        ],
      },
    });
  });
});
