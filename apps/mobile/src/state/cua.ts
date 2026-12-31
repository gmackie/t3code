import { createCuaEnvironmentAtoms } from "@t3tools/client-runtime/state/cua";
import { type CuaWindowPreviewState } from "@t3tools/contracts/cua";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

const cuaEnvironment = createCuaEnvironmentAtoms(connectionAtomRuntime);

const IDLE: CuaWindowPreviewState = { status: "idle" };

/** Subscribes while mounted; the server captures the driven window only for mounted subscribers. */
export function useCuaWindowPreview(threadRef: ScopedThreadRef | null): CuaWindowPreviewState {
  const query = useEnvironmentQuery(
    threadRef === null
      ? null
      : cuaEnvironment.windowPreview({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
  );
  return query.data ?? IDLE;
}
