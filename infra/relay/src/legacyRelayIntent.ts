import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const uuid = Schema.String.check(Schema.isUUID());
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
export const Worker = Schema.Struct({
  workerName: Schema.NonEmptyString,
  accountId: Schema.NonEmptyString,
  deploymentId: uuid,
  versionId: uuid,
});
export const Change = Schema.Struct({ id: uuid, headSha: sha });
export const Intent = Schema.Struct({
  operationId: uuid,
  targetId: Schema.Literal("bba5e326-6222-4e52-877d-f4def3ef9874"),
  commit: sha,
  predecessor: Worker,
  changes: Schema.NonEmptyArray(Change),
});

const decode = Schema.decodeEffect(Schema.fromJsonString(Intent));
const encode = Schema.encodeEffect(Schema.fromJsonString(Intent));

// This record must outlive the wrapper lock, even when the provider commits
// and the process dies before any response or receipt is available.
export const admitLegacyRelease = Effect.fn("relay.admitLegacyRelease")(function* (
  pending: string,
  permit: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const intent = yield* decode(yield* fs.readFileString(permit), { onExcessProperty: "error" });
  if (yield* fs.exists(pending)) return yield* Effect.fail("Outstanding relay evidence");
  const bytes = new TextEncoder().encode(yield* encode(intent));
  const file = yield* fs.open(pending + ".intent", { flag: "wx", mode: 0o600 });
  yield* file.writeAll(bytes);
  yield* file.sync;
  const directory = yield* fs.open(path.dirname(pending));
  yield* directory.sync;
  yield* fs.remove(permit);
}, Effect.scoped);
