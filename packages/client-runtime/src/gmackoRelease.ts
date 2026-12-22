import {
  GmackoReleaseInput,
  type GmackoReleaseResult,
  GmackoReleaseView,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

const isCall = Schema.is(GmackoReleaseInput);
const sameView = Schema.toEquivalence(GmackoReleaseView);

type Snapshot = {
  readonly phase: "idle" | "loading" | "invalid" | "unavailable" | "unknown" | "stale" | "ready";
  readonly operationId?: string;
  readonly view?: GmackoReleaseView;
  readonly request?: Extract<GmackoReleaseInput, { tool: "relay_release_request" }>;
};

function read(value: string): GmackoReleaseInput | null {
  const id = value.trim();
  const call = id.startsWith("operation:")
    ? { connection: "runway", tool: "relay_release_status", arguments: { operationId: id } }
    : {
        connection: "runway",
        tool: "relay_release_plan",
        arguments: { mergeSha: id, stage: "staging" },
      };
  return isCall(call) ? call : null;
}

// Reopening the view must not offer a submission whose reply was lost.
const submitted = new Set<string>();

// One tracker per mounted environment. Only the operation ID survives a failed read.
// A submission consumes the action before dispatch, even if its response never arrives.
export function createReleaseTracker(
  send: (input: GmackoReleaseInput) => Promise<GmackoReleaseResult | null>,
) {
  let state: Snapshot = { phase: "idle" };
  let latest: GmackoReleaseView | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: Snapshot) => {
    state = next;
    for (const change of listeners) change();
  };
  async function run(input: GmackoReleaseInput | null) {
    if (state.phase === "loading") return;
    if (!input) return publish({ phase: "invalid" });
    const write = input.tool === "relay_release_request";
    const expected = write
      ? state.operationId
      : input.tool === "relay_release_status"
        ? input.arguments.operationId
        : undefined;
    const known = expected ? { operationId: expected } : {};
    if (write && expected) submitted.add(expected);
    publish({ phase: "loading", ...known });
    const result = await send(input).catch(() => null);
    const view = result?.release;
    if (!view || "outcome" in view || (expected && expected !== view.operationId)) {
      return publish({ phase: write ? "unknown" : "unavailable", ...known });
    }
    const previous = latest?.operationId === view.operationId ? latest : undefined;
    if (
      previous &&
      (view.planDigest !== previous.planDigest ||
        view.mergeSha !== previous.mergeSha ||
        view.revision < previous.revision ||
        (view.revision === previous.revision && !sameView(view, previous)))
    ) {
      return publish({ phase: write ? "unknown" : "stale", operationId: previous.operationId });
    }
    latest = view;
    const request =
      input.tool === "relay_release_plan" &&
      result.canRequest &&
      !submitted.has(view.operationId) &&
      view.leg !== "rollback" &&
      view.decision === "none" &&
      view.execution === "planned" &&
      view.delivery === "pending"
        ? ({
            connection: "runway",
            tool: "relay_release_request",
            arguments: { planDigest: view.planDigest, leg: view.leg },
          } as const)
        : undefined;
    publish({
      phase: "ready",
      operationId: view.operationId,
      view,
      ...(request ? { request } : {}),
    });
  }
  const refresh = () => run(read(state.operationId ?? ""));
  return {
    snapshot: () => state,
    subscribe: (change: () => void) => {
      listeners.add(change);
      return () => {
        listeners.delete(change);
      };
    },
    lookup: (text: string) => run(read(text)),
    refresh,
    request: () => state.request && run(state.request),
    async copyReviewId(copy: (id: string) => void) {
      const id = state.view?.reviewRequestId;
      if (!id) return;
      await refresh();
      if (listeners.size && state.view?.reviewRequestId === id) copy(id);
    },
  };
}

const phases = {
  idle: msg("Enter a merge SHA to inspect a plan or an operation ID to continue on this machine."),
  invalid: msg("Enter a full 40-character merge SHA or a Runway operation ID."),
  loading: msg("Checking Runway…"),
  unavailable: msg("Release on hold. Check the Portal connection and access to Runway."),
  unknown: msg("Request outcome unknown. Check the original operation without submitting again."),
  stale: msg("Runway returned an older or conflicting status. Check again."),
};
const labels = {
  none: msg("No decision"),
  pending: msg({ context: "release review or step not finished" })`Pending`,
  approved: msg("Approved"),
  denied: msg("Denied"),
  expired: msg("Expired"),
  unknown: msg("Unknown"),
  planned: msg("Planned"),
  failed: msg("Failed"),
  healthy: msg("Healthy"),
  confirmed: msg("Confirmed"),
  upload: msg("Upload"),
  promote: msg("Promotion"),
  rollback: msg("Rollback"),
};

export function releasePresentation(state: Snapshot, m: M) {
  const { view } = state;
  const review = view?.reviewRequestId !== undefined;
  return {
    title: m(msg("Relay release")),
    target: "gmackie/t3code · custom-local · gmacko-relay · staging",
    input: m(msg("Merge SHA or operation ID")),
    lookup: m(msg("Look up release")),
    refresh: m(msg("Check status")),
    request: m(msg("Request review")),
    copy: m(msg("Copy review request ID")),
    busy: state.phase === "loading",
    canRequest: state.request !== undefined,
    notice:
      state.phase !== "ready"
        ? m(phases[state.phase])
        : view?.decision === "pending" && !review
          ? m(msg("Review handoff on hold. Check status later."))
          : null,
    rows: view
      ? ([
          [m(msg("Decision")), m(labels[view.decision])],
          [m(msg("Execution")), m(labels[view.execution])],
          [
            m(msg("Delivery")),
            view.delivery === "pending" ? m(msg("Awaiting receipts")) : m(labels[view.delivery]),
          ],
          [m(msg("Release step")), m(labels[view.leg])],
          [m(msg("Merge SHA")), view.mergeSha],
          [m(msg("Plan digest")), view.planDigest],
          [m(msg("Revision")), String(view.revision)],
          [
            m(msg("Last observed")),
            DateTime.toDateUtc(DateTime.makeUnsafe(view.observedAt)).toLocaleString(),
          ],
        ] as const)
      : [],
    operation: m(msg("Operation ID")),
    handoff: review
      ? m(
          msg(
            "In Gmacko Staging, open Approvals → Review a Runway release. Paste the ID and choose View with passkey. If the reply was lost, the same reviewer must use Check decision with passkey for that ID.",
          ),
        )
      : null,
  };
}
