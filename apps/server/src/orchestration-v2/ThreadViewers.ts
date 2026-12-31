/**
 * Which threads a client is showing: every live `subscribeThread` stream is one viewer.
 * Background work that only matters to someone looking (polling a linked pull request)
 * asks here and slows down for threads nobody is looking at.
 */
import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";

/**
 * How long a thread still counts as shown after its last viewer left, so switching between
 * threads, or a reconnect, does not drop it to the slow cadence and back.
 */
const LINGER_MS = 2 * 60_000;

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /** Counts the thread as shown while `stream` runs. */
    readonly track: (
      threadId: string,
    ) => <A, E, R>(stream: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>;
    readonly view: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly whenViewed: (threadId: string) => Effect.Effect<void>;
    readonly isViewed: (threadId: string) => boolean;
    /** The threads shown now, or within the last couple of minutes. */
    readonly viewed: Effect.Effect<ReadonlySet<string>>;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

/** @public */
export const make = Effect.sync(() => {
  const open = new Map<string, number>();
  const leftAt = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();

  const arrive = (threadId: string) =>
    Effect.sync(() => {
      open.set(threadId, (open.get(threadId) ?? 0) + 1);
      leftAt.delete(threadId);
      const listeners = waiting.get(threadId);
      if (listeners) {
        waiting.delete(threadId);
        for (const wake of listeners) wake();
      }
    });
  const leave = (threadId: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const remaining = (open.get(threadId) ?? 1) - 1;
        if (remaining > 0) {
          open.set(threadId, remaining);
          return;
        }
        open.delete(threadId);
        leftAt.set(threadId, now);
      }),
    );

  const track: ThreadViewers["Service"]["track"] = (threadId) => (stream) =>
    Stream.fromEffect(arrive(threadId)).pipe(
      Stream.flatMap(() => stream),
      Stream.ensuring(leave(threadId)),
    );

  const viewed = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      for (const [threadId, at] of leftAt) if (now - at >= LINGER_MS) leftAt.delete(threadId);
      return new Set([...open.keys(), ...leftAt.keys()]) as ReadonlySet<string>;
    }),
  );

  return ThreadViewers.of({
    track,
    viewed,
    view: Effect.fn("ThreadViewers.view")((threadId: string) =>
      Effect.asVoid(Effect.acquireRelease(arrive(threadId), () => leave(threadId))),
    ),
    whenViewed: Effect.fn("ThreadViewers.whenViewed")((threadId) =>
      Effect.callback<void>((resume) => {
        if (open.has(threadId)) return resume(Effect.void);
        const listeners = waiting.get(threadId) ?? new Set<() => void>();
        waiting.set(threadId, listeners);
        const wake = () => resume(Effect.void);
        listeners.add(wake);
        return Effect.sync(() => {
          listeners.delete(wake);
          if (listeners.size === 0 && waiting.get(threadId) === listeners) waiting.delete(threadId);
        });
      }),
    ),
    isViewed: (threadId) => open.has(threadId),
    previewTheme: (threadId) => [...(previewThemes.get(threadId) ?? [])].at(-1),
    // Once a viewer leaves, use the previous viewer's palette without persisting device settings.
    watchPreviewTheme: (threadId, theme) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => {
            const active = previewThemes.get(threadId) ?? new Set<HtmlPreviewTheme>();
            const entry = { ...theme };
            active.add(entry);
            previewThemes.set(threadId, active);
            return { active, entry };
          }),
          ({ active, entry }) =>
            Effect.sync(() => {
              active.delete(entry);
              if (active.size === 0) previewThemes.delete(threadId);
            }),
        ).pipe(Effect.as(Stream.succeed(true as const).pipe(Stream.concat(Stream.never)))),
      ),
  });
});

export const layer = Layer.effect(ThreadViewers, make);
