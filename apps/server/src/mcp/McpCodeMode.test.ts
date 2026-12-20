import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { executeCode } from "./McpCodeMode.ts";

it.effect("composes calls using only JSON and isolates globals between requests", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const invoke = (name: string, args: Record<string, unknown>) =>
      Effect.sync(() => {
        calls.push(name);
        return { count: Number(args.count ?? 0) + 1 };
      });
    expect(
      yield* executeCode(
        `
      globalThis.saved = 1;
      const first = await call("issues.find", {});
      const second = await call("tracker.count", first);
      return [second.count, typeof process, typeof require, typeof fetch, typeof WebAssembly];
    `,
        invoke,
      ),
    ).toEqual([2, "undefined", "undefined", "undefined", "undefined"]);
    expect(calls).toEqual(["issues.find", "tracker.count"]);
    expect(yield* executeCode("return typeof saved", invoke)).toBe("undefined");
  }),
);

it.effect("bounds runaway scripts, unresolved promises, output and the number of dispatches", () =>
  Effect.gen(function* () {
    let calls = 0;
    const invoke = () => Effect.sync(() => ++calls);
    for (const code of [
      "while (true) {}",
      "await new Promise(() => {})",
      'return "x".repeat(500000)',
      'for (let i=0; i<30; i++) await call("test.get", {})',
    ]) {
      expect(yield* executeCode(code, invoke).pipe(Effect.isFailure)).toBe(true);
    }
    expect(calls).toBe(16);
  }),
);
