import { expect, it } from "@effect/vitest";
import { gmackoReleaseTools } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { McpPoolCallToolResult } from "./McpClientPool.ts";
import * as Runway from "./Runway.ts";

const hex = "a".repeat(64);
const mergeSha = "b".repeat(40);
const planDigest = `sha256:${hex}`;
const operationId = `operation:relay-${hex}:upload:1`;
const plan = {
  connection: "runway",
  tool: "relay_release_plan",
  arguments: { mergeSha, stage: "staging" },
};
const request = {
  connection: "runway",
  tool: "relay_release_request",
  arguments: { planDigest, leg: "upload" },
};
const view = {
  operationId,
  planDigest,
  mergeSha,
  stage: "staging",
  leg: "upload",
  revision: 1,
  observedAt: 1,
  decision: "none",
  execution: "planned",
  delivery: "pending",
};
const ok = (structuredContent: unknown): McpPoolCallToolResult => ({
  content: [],
  structuredContent,
});

function portal() {
  const sent: unknown[] = [];
  const state = {
    authorized: true,
    current: true,
    revokeOnCall: false,
    effects: Object.fromEntries(
      Object.entries(gmackoReleaseTools).map(([name, { effect }]) => [name, effect]),
    ) as Record<string, string>,
    reply: ok(view),
  };
  const run = (input: unknown) =>
    Runway.invoke(
      { authorize: () => Effect.sync(() => state.authorized) },
      { endpoint: "https://portal.example/mcp" },
      undefined,
      input,
      {
        tools: ["portal_search_tools", "portal_describe", "portal_call"].map((name) => ({
          name,
          inputSchema: {},
        })),
        call: (name, args) =>
          Effect.sync(() => {
            if (name === "portal_search_tools") {
              const items = Object.entries(state.effects).map(([tool, effect]) => ({
                connection: "runway",
                name: tool,
                effect,
              }));
              return ok({ items, total: items.length });
            }
            if (name === "portal_describe") {
              const tool = args.tool as keyof typeof gmackoReleaseTools;
              const { effect, properties } = gmackoReleaseTools[tool];
              return ok({
                connection: "runway",
                tool,
                effect,
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties,
                  required: Object.keys(properties),
                },
              });
            }
            sent.push(args);
            if (state.revokeOnCall) state.authorized = false;
            return state.reply;
          }),
      },
      Effect.sync(() => state.current),
    );
  return { state, sent, run };
}

it.effect("holds a release call unless its caller, contract and connection all check out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10);
    const { state, sent, run } = portal();
    const held = (input: unknown) => Effect.isFailure(run(input));

    state.authorized = false;
    expect(yield* held(request)).toBe(true);
    state.authorized = true;
    state.current = false;
    expect(yield* held(request)).toBe(true);
    state.current = true;
    expect(
      yield* held({ ...request, arguments: { ...request.arguments, reviewRequestId: "x" } }),
    ).toBe(true);
    expect(yield* held({ ...plan, arguments: { mergeSha, stage: "production" } })).toBe(true);
    state.effects.relay_release_request = "read";
    expect(yield* held(request)).toBe(true);
    state.effects.relay_release_request = "write";
    expect(sent).toEqual([]);

    expect(yield* run(plan)).toEqual({ release: view, canRequest: true });
    state.reply = ok({ ...view, mergeSha: "c".repeat(40) });
    expect(yield* held(plan)).toBe(true);
    state.reply = ok({ ...view, privatePlan: "secret" });
    expect(yield* held(plan)).toBe(true);
    state.reply = ok(view);
    state.revokeOnCall = true;
    expect(yield* held(plan)).toBe(true);
  }),
);

it.effect("reports a lost submission by its own operation and sends it once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10);
    const { state, sent, run } = portal();
    const lost = { operationId, outcome: "unknown" };
    state.reply = { ...ok(lost), isError: true };
    expect(yield* run(request)).toEqual({ release: lost, canRequest: false });
    expect(sent).toEqual([request]);

    expect(yield* Effect.isFailure(run(plan))).toBe(true);
    state.reply = {
      ...ok({ ...lost, operationId: operationId.replace("upload", "promote") }),
      isError: true,
    };
    expect(yield* Effect.isFailure(run(request))).toBe(true);
  }),
);
