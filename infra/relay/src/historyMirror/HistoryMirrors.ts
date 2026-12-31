import type {
  HistoryMirrorBatch,
  HistoryMirrorRead,
  HistoryMirrorChanges,
  HistoryMirrorState,
} from "@t3tools/contracts/historyMirror";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class HistoryMirrorError extends Schema.TaggedError<HistoryMirrorError>()(
  "HistoryMirrorError",
  { operation: Schema.Literals(["state", "publish", "changes", "clear"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `History mirror '${this.operation}' failed`;
  }
}

/** One linked host's mirror. The key keeps a relinked host from reaching an older one's records. */
export interface HistoryMirrorOwner {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

export const historyMirrorName = (owner: HistoryMirrorOwner) =>
  JSON.stringify([owner.environmentId, owner.environmentPublicKey]);

export class HistoryMirrors extends Context.Service<
  HistoryMirrors,
  {
    readonly state: (
      owner: HistoryMirrorOwner,
    ) => Effect.Effect<HistoryMirrorState, HistoryMirrorError>;
    readonly publish: (
      owner: HistoryMirrorOwner,
      batch: HistoryMirrorBatch,
    ) => Effect.Effect<HistoryMirrorState, HistoryMirrorError>;
    readonly changes: (
      owner: HistoryMirrorOwner,
      userId: string,
      query: HistoryMirrorRead,
    ) => Effect.Effect<HistoryMirrorChanges | null, HistoryMirrorError>;
    readonly clear: (owner: HistoryMirrorOwner) => Effect.Effect<void, HistoryMirrorError>;
  }
>()("t3code-relay/historyMirror/HistoryMirrors") {}
