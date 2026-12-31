import { it } from "@effect/vitest";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import { clefConfig } from "../../clefConfig.ts";
import { rankPromptSuggestions } from "./clefRanking.ts";
import {
  parsePromptCandidates,
  suggestionContext,
  usablePromptCandidates,
} from "./clefCandidates.ts";

const accountId = "a".repeat(32);
const configured = clefConfig.pipe(
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: { T3CODE_CLEF_ACCOUNT_ID: accountId, T3CODE_CLEF_API_TOKEN: "test-key" },
      }),
    ),
  ),
);
const input = {
  user: "Fix the login bug.",
  assistant: "The fix is ready.",
  candidates: ["Show the diff", "Commit it", "Run the tests", "Explain it", "Show me"],
};
const message = {
  messageId: MessageId.make("prompt"),
  createdBy: "user",
  creationSource: "web",
  text: input.user,
  attachments: [],
} as const;

it("rejects malformed lists, repeats and imitated wakes", () => {
  const turn = {
    appThread: {
      lineage: {
        relationshipToParent: null,
        parentThreadId: null,
        rootThreadId: ThreadId.make("thread"),
      },
    },
    inlineContextLength: 8,
    message: {
      ...message,
      text: "handoff " + input.user,
      attachments: [
        ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("screenshot"),
          name: "login.png",
          mimeType: "image/png",
          sizeBytes: 20,
        }),
      ],
    },
  };
  expect(parsePromptCandidates("not JSON")).toEqual([]);
  expect(
    usablePromptCandidates(turn, [
      " Fix  the LOGIN bug.",
      "Delegated task finished",
      "...",
      "Show the diff",
      "show  the diff",
    ]),
  ).toEqual(["Show the diff"]);
});

const answer = (probabilities: Record<string, number>) =>
  Response.json({
    success: true,
    result: { answers: { next: { type: "choice", choice: "s3", probabilities } } },
  });

it.effect("orders the original prompts by Clef 2 probability and preserves ties", () =>
  Effect.gen(function* () {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(answer({ s5: 0.1, s3: 0.5, s2: 0.2, s4: 0.1, s1: 0.1 }));
    const config = yield* configured;
    const ranked = yield* rankPromptSuggestions(config, {
      ...suggestionContext(
        { message: { ...message, text: "old context" + "x".repeat(5000) + input.user } },
        "y".repeat(5000) + input.assistant,
      ),
      candidates: input.candidates,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(ranked).toEqual([
      "Run the tests",
      "Commit it",
      "Show the diff",
      "Explain it",
      "Show me",
    ]);

    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/clef-2`,
    );
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("clef-2");
    expect(body.state.user).not.toContain("old context");
    expect(body.state.user).toContain(input.user);
    expect(body.state.user).toHaveLength(2000);
    expect(body.state.assistant).toHaveLength(4000);
    expect(body.state.assistant.endsWith(input.assistant)).toBe(true);
    expect(body.questions.next.type).toBe("choice");
    expect(Object.values(body.questions.next.criteria)).toEqual(input.candidates);
  }),
);

it.effect("keeps prompts local without dedicated credentials or a second option", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const config = yield* clefConfig.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: "unrelated-key" },
          }),
        ),
      ),
    );
    const local = yield* rankPromptSuggestions(config, input).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(local).toEqual(input.candidates);
    yield* rankPromptSuggestions(yield* configured, { ...input, candidates: ["Only option"] }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect(
  "falls back on a partial distribution or unavailable ranker and aborts slow requests",
  () =>
    Effect.gen(function* () {
      const upstream = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(answer({ s1: 0.1, s2: 0.2, s3: 0.7 }))
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockReturnValueOnce(Promise.withResolvers<Response>().promise);
      const rank = rankPromptSuggestions(yield* configured, input).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
      expect(yield* rank).toEqual(input.candidates);
      expect(yield* rank).toEqual(input.candidates);
      const pending = yield* Effect.forkChild(rank);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(pending)).toEqual(input.candidates);
      expect(upstream.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    }),
);
