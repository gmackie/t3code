import { UnityHookError } from "@t3tools/contracts/unityHooks";
import * as Effect from "effect/Effect";

// Decode failures can carry viewer tickets, bridge tokens, or private command arguments.
export const mapGameError =
  (fields: Pick<UnityHookError, "code" | "reason">) =>
  <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logDebug(fields.reason, { code: fields.code, cause: cause._tag }),
      ),
      Effect.mapError(() => new UnityHookError(fields)),
    );
