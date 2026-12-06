import type { ErrorEvent } from "@sentry/react-native";
import { describe, expect, it } from "vite-plus/test";

import { scrubSentryBreadcrumb, scrubSentryEvent } from "./sentry-privacy";

describe("scrubSentryBreadcrumb", () => {
  it("drops console breadcrumbs", () => {
    expect(
      scrubSentryBreadcrumb({
        category: "console",
        message: "prompt text",
        data: { arguments: [] },
      }),
    ).toBeNull();
  });

  it("keeps only method, status and host on network breadcrumbs", () => {
    expect(
      scrubSentryBreadcrumb({
        type: "http",
        category: "fetch",
        data: {
          method: "POST",
          status_code: 401,
          url: "https://user:pw@api.example.com/v1/files?path=/Users/me/secret.ts",
          body: '{"prompt":"hello"}',
          request_body_size: 18,
        },
      }),
    ).toEqual({
      type: "http",
      category: "fetch",
      data: { method: "POST", status_code: 401, url: "https://api.example.com" },
    });
  });

  it("drops nested data and redacts URLs in other breadcrumbs", () => {
    expect(
      scrubSentryBreadcrumb({
        category: "navigation",
        message: "opened t3code://pair?code=secret",
        data: { from: "/a?x=1", to: "https://h.example/b?y=2", params: { draft: "hi" }, n: 1 },
      }),
    ).toEqual({
      category: "navigation",
      message: "opened t3code://pair",
      data: { from: "/a", to: "https://h.example", n: 1 },
    });
  });
});

describe("scrubSentryEvent", () => {
  it("removes request payloads, personal fields and extras and scrubs breadcrumbs", () => {
    const event: ErrorEvent = {
      type: undefined,
      message: "failed https://h.example/x?token=t",
      logentry: { message: "failed %s", params: ["secret"] },
      exception: {
        values: [
          {
            type: "Error",
            value:
              "GET https://h.example/y?q=1 failed reading /Users/me/repo/.env with Bearer abcdefgh12345678",
          },
        ],
      },
      request: {
        url: "https://h.example/z?token=t",
        data: "body",
        query_string: "token=t",
        headers: { Authorization: "Bearer t" },
        cookies: { session: "s" },
      },
      breadcrumbs: [
        { category: "console", message: "log" },
        { category: "xhr", data: { url: "https://h.example/w?k=v", method: "GET" } },
      ],
      user: { id: "install-id", email: "me@example.com", ip_address: "1.2.3.4", username: "me" },
      server_name: "Someone's iPhone",
      contexts: { device: { name: "Someone's iPhone", model: "iPhone17,1" } },
      extra: { payload: "tool output" },
    };

    expect(scrubSentryEvent(event)).toEqual({
      type: undefined,
      message: "failed https://h.example",
      logentry: { message: "failed %s" },
      exception: {
        values: [
          {
            type: "Error",
            value: "GET https://h.example failed reading [path] with Bearer [redacted]",
          },
        ],
      },
      request: { url: "https://h.example" },
      breadcrumbs: [{ category: "xhr", data: { url: "https://h.example", method: "GET" } }],
      user: { id: "install-id" },
      contexts: { device: { model: "iPhone17,1" } },
    });
  });
});
