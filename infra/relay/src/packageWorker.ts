import { makeDurableObjectBridge, makeWorkerBridge } from "@alchemy.run/cloudflare/Bridge";
import { DurableObject, WorkerEntrypoint, env } from "cloudflare:workers";

import entrypoint from "./worker.ts";

// Alchemy's generated entry inlines the stage. Read its existing binding instead
// so the same bytes can move between environments without sharing namespaces.
const { ALCHEMY_STAGE: stage, ALCHEMY_STACK_NAME: name } = env as Record<string, unknown>;
if (name !== "T3CodeRelay" || typeof stage !== "string" || !stage.trim()) {
  throw new Error("Missing relay stack identity");
}
const meta = { entrypoint, stack: { name, stage } };
export default makeWorkerBridge(WorkerEntrypoint, meta);
export class HookInboxObject extends makeDurableObjectBridge(
  DurableObject,
  // @ts-expect-error Alchemy beta.85 accepts layers in makeEntrypointLayer but declares only effects here.
  meta,
)("HookInboxObject") {}
export class HistoryMirrorObject extends makeDurableObjectBridge(
  DurableObject,
  // @ts-expect-error Alchemy beta.85 accepts layers in makeEntrypointLayer but declares only effects here.
  meta,
)("HistoryMirrorObject") {}
