import { expect, it } from "@effect/vitest";
import { authorizeRoute, routeRequest } from "./GmackoRoute.ts";

it("keeps operation data on T3 and pins dispatch to the original approved destination", () => {
  const input = {
    projectId: "private-project",
    title: "Check",
    message: "private prompt",
    clientRequestId: "r1",
  };
  const route = routeRequest({ id: "mini", operation: "launch", input });
  expect(route?.request).toEqual({ id: "mini", operation: "launch" });
  expect(route && authorizeRoute(route, { id: "other", operation: "launch" })).toBeUndefined();
  expect(route && authorizeRoute(route, { id: "mini", operation: "toggle" })).toBeUndefined();
  expect(route && authorizeRoute(route, { id: "mini", operation: "launch" })).toEqual({
    name: "t3_thread_launch",
    arguments: { ...input, environmentId: "mini" },
  });
  expect(
    routeRequest({ id: "mini", operation: "launch", input: { ...input, environmentId: "other" } }),
  ).toBeUndefined();
  expect(
    routeRequest({
      id: "mini",
      operation: "toggle",
      input: { name: "a", server: { command: "echo" } },
    }),
  ).toBeUndefined();
  expect(routeRequest({ id: "mini", operation: "toString" })).toBeUndefined();
  const read = routeRequest({ id: "mini", operation: "read" });
  expect(read && authorizeRoute(read, read.request)).toEqual({
    name: "t3_environment_read",
    arguments: { environmentId: "mini" },
  });
  const toggle = routeRequest({
    id: "mini",
    operation: "toggle",
    input: { name: "docs", enabled: false },
  });
  expect(toggle && authorizeRoute(toggle, toggle.request)).toEqual({
    name: "t3_mcp_server_update",
    arguments: { name: "docs", server: { enabled: false }, environmentId: "mini" },
  });
});
