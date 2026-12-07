import { expect, it } from "vite-plus/test";

import { routeInspectorRevealKey } from "./thread-inspector-reveal";

it("reopens only the Files column for a new thread, never the review column", () => {
  const reveal = (routeInspectorKind: "files" | "review" | undefined, threadCwd: string | null) =>
    routeInspectorRevealKey({ routeInspectorKind, threadCwd, threadIdentity: "env:thread-b" });

  expect(reveal("files", "/repo")).toBe("env:thread-b");
  expect(reveal("files", null)).toBeUndefined();
  expect(reveal("review", "/repo")).toBeUndefined();
  expect(reveal(undefined, "/repo")).toBeUndefined();
});
