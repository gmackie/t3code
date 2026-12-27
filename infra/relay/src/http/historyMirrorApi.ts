import type { HistoryMirrorBatch, HistoryMirrorRead } from "@t3tools/contracts/historyMirror";
import * as Effect from "effect/Effect";
import * as HttpApiError from "effect/http-api/HttpApiError";

import type { EnvironmentLinks } from "../environments/EnvironmentLinks.ts";
import type { HistoryMirrors, HistoryMirrorOwner } from "../historyMirror/HistoryMirrors.ts";

/** A host may only write the mirror its own credential names. */
export const hostHistoryMirror = Effect.fnUntraced(function* (
  mirrors: Pick<HistoryMirrors["Service"], "state" | "publish">,
  principal: HistoryMirrorOwner,
  environmentId: string,
  batch?: HistoryMirrorBatch,
) {
  if (
    principal.environmentId !== environmentId ||
    (batch !== undefined && batch.environmentId !== environmentId) ||
    (batch?.configure && batch.configure.hostKey.trim() !== principal.environmentPublicKey.trim())
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  const owner = {
    environmentId: principal.environmentId,
    environmentPublicKey: principal.environmentPublicKey,
  };
  return batch === undefined ? yield* mirrors.state(owner) : yield* mirrors.publish(owner, batch);
});

/** An account may read the mirror of a host it has linked. */
export const accountHistoryMirror = Effect.fnUntraced(function* (
  mirrors: Pick<HistoryMirrors["Service"], "changes">,
  links: Pick<EnvironmentLinks["Service"], "getForUser">,
  userId: string,
  environmentId: string,
  query: HistoryMirrorRead,
) {
  const link = yield* links.getForUser({ userId, environmentId });
  if (link === null) return yield* new HttpApiError.Unauthorized({});
  const page = yield* mirrors.changes(
    { environmentId, environmentPublicKey: link.environmentPublicKey },
    userId,
    query,
  );
  if (!page) return yield* new HttpApiError.Unauthorized({});
  return page;
});
