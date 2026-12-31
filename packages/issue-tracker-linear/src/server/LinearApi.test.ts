import { expect, it } from "@effect/vitest";
import { IssueTrackerAccountId } from "@t3tools/contracts/issue";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as LinearApi from "./LinearApi.ts";

function harness(env: Record<string, string> = {}) {
  const credentials = new Map<string | null, IssueTrackerCredential>();
  const requests: Array<[string, string | undefined]> = [];
  const http = HttpClient.make((request, url) => {
    requests.push([url.href, request.headers.authorization]);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          data: {
            viewer: {
              id: "one",
              name: "Sam",
              displayName: "Sam",
              email: "sam@acme.test",
              avatarUrl: null,
            },
            organization: { urlKey: "acme" },
            teams: { nodes: [] },
            reactionDelete: { success: true },
          },
        }),
      ),
    );
  });
  const api = LinearApi.make.pipe(
    Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
      credentials: {
        get: () =>
          Effect.map(IssueTrackerHost.IssueTrackerAccount, (id) =>
            Option.fromUndefinedOr(credentials.get(id)),
          ),
      },
    }),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
  return { api, credentials, requests };
}

it.effect("keeps each account's endpoint and key together across probes, reads and writes", () =>
  Effect.gen(function* () {
    const test = harness({ T3CODE_LINEAR_API_URL: "https://default.example/graphql" });
    const api = yield* test.api;
    expect(yield* api.serverUrl).toBe("https://default.example/graphql");
    yield* api.viewer({ token: "probe", fields: { serverUrl: "https://new.example" } });
    const second = IssueTrackerAccountId.make("second");
    test.credentials.set(null, { token: "first", fields: {} });
    test.credentials.set(second, {
      token: "second",
      fields: { serverUrl: "https://second.example/api" },
    });
    const asSecond = Effect.provideService(IssueTrackerHost.IssueTrackerAccount, second);
    expect(yield* api.serverUrl.pipe(asSecond)).toBe("https://second.example/api");
    yield* Effect.all([api.viewer(), api.deleteReaction("r").pipe(asSecond)], { concurrency: 2 });
    expect(test.requests).toHaveLength(3);
    expect(test.requests).toContainEqual(["https://new.example/graphql", "probe"]);
    expect(test.requests).toContainEqual(["https://default.example/graphql", "first"]);
    expect(test.requests).toContainEqual(["https://second.example/api", "second"]);

    test.credentials.set(second, {
      token: "updated",
      fields: { serverUrl: "https://updated.example" },
    });
    yield* api.viewer().pipe(asSecond);
    expect(test.requests.at(-1)).toEqual(["https://updated.example/graphql", "updated"]);
  }),
);

it.effect("never sends a key to the fallback endpoint when the configured URL is invalid", () =>
  Effect.gen(function* () {
    const test = harness();
    const api = yield* test.api;
    expect(yield* api.serverUrl).toBe("https://api.linear.app/graphql");
    const invalid = { token: "probe", fields: { serverUrl: "http://tasks.example" } };
    expect((yield* Effect.flip(api.viewer(invalid))).reason).toBe("unauthenticated");
    test.credentials.set(null, invalid);
    expect((yield* Effect.flip(api.deleteReaction("r"))).reason).toBe("unauthenticated");
    expect(test.requests).toEqual([]);
  }),
);
