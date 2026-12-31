import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type GmackoRelayConfirmation,
  GmackoReleaseCallInput,
  type GmackoReleaseCallResult,
  type GmackoReleaseInput,
  GmackoReleaseView,
} from "@t3tools/contracts/gmackoRelease";
import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import { relayEnrollmentProblem } from "./relayEnrollment.ts";

const isInput = Schema.is(GmackoReleaseCallInput);
const isExplained = Schema.is(RelayEnrollmentError);
const equalViews = Schema.toEquivalence(GmackoReleaseView);
/**
 * Whether two replies at one revision agree. Each read has its own time, and only a status reply
 * carries the optional fields, so a field that one of them lacks is not a conflict.
 */
const sameView = (one: GmackoReleaseView, other: GmackoReleaseView) =>
  equalViews({ ...one, ...other, observedAt: 1 }, { ...other, ...one, observedAt: 1 });

type Snapshot = {
  readonly phase:
    | "idle"
    | "loading"
    | "invalid"
    | "failed"
    | "unknown"
    | "stale"
    | "confirm"
    | "ready";
  readonly operationId?: string;
  readonly view?: GmackoReleaseView;
  readonly error?: unknown;
  readonly nothingRequested?: boolean;
  readonly confirmation?: GmackoRelayConfirmation;
  /** A write for this operation may have been sent, and no later answer has settled it. */
  readonly unsettled?: true;
  readonly request?: Extract<GmackoReleaseInput, { tool: "relay_release_request" }>;
};

/** Refusals that asking again from the same plan can get past. */
const passing = new Set<RelayEnrollmentError["reason"]>([
  "confirmAgain",
  "offline",
  "portalUnavailable",
  "storage",
  "unavailable",
]);

type Reply = { readonly value: GmackoReleaseCallResult } | { readonly error: unknown };

function read(id: string): GmackoReleaseCallInput | null {
  // The machine knows which stage it is enrolled for.
  const input = id.startsWith("operation:")
    ? {
        action: "read",
        call: {
          connection: "runway",
          tool: "relay_release_status",
          arguments: { operationId: id },
        },
      }
    : { action: "lookup", mergeSha: id };
  return isInput(input) ? input : null;
}

// One tracker per mounted environment. The machine remembers which writes were sent, so a lost
// reply stays unknown on every client and after a reload.
export function createReleaseTracker(send: (input: GmackoReleaseCallInput) => Promise<Reply>) {
  let state: Snapshot = { phase: "idle" };
  let latest: GmackoReleaseView | undefined;
  let asked: Snapshot = state;
  const unsettled = new Set<string>();
  const listeners = new Set<() => void>();
  const publish = (next: Snapshot) => {
    const { operationId } = next;
    if (operationId !== undefined) {
      if (next.phase === "unknown") unsettled.add(operationId);
      if (next.phase === "ready") unsettled.delete(operationId);
    }
    state =
      operationId !== undefined && unsettled.has(operationId) ? { ...next, unsettled: true } : next;
    for (const change of listeners) change();
  };
  async function run(input: GmackoReleaseCallInput, operationId?: string) {
    if (state.phase === "loading") return;
    const known = operationId === undefined ? {} : { operationId };
    publish({ phase: "loading", ...known });
    const reply = await send(input).catch((error: unknown) => ({ error }));
    if ("error" in reply) {
      // The machine explains a write it did not send. Any other failure may have hidden its answer.
      const { error } = reply;
      const explained = isExplained(error);
      if (input.action === "confirm" || input.action === "prepare") {
        const unknown = explained ? error.reason === "alreadySent" : input.action === "confirm";
        if (unknown) return publish({ phase: "unknown", ...known });
        // Nothing was sent, so the plan they were reading comes back.
        const { request, ...plan } = asked;
        const again = request && (!explained || passing.has(error.reason));
        return publish({ ...plan, ...(again ? { request } : {}), phase: "failed", error });
      }
      // A failed check settles nothing, so an unknown outcome stays unknown.
      const lost = operationId !== undefined && unsettled.has(operationId);
      return publish({ phase: lost ? "unknown" : "failed", error, ...known });
    }
    const { value } = reply;
    if (value.kind === "unknown" || value.kind === "call") {
      return publish({ phase: "unknown", ...known });
    }
    if (value.kind === "confirm") {
      return publish({ phase: "confirm", ...known, confirmation: value.confirmation });
    }
    const { release: view, canRequest, unanswered, nothingRequested } = value;
    const previous = latest?.operationId === view.operationId ? latest : undefined;
    if (
      (operationId !== undefined && operationId !== view.operationId) ||
      (previous &&
        (view.planDigest !== previous.planDigest ||
          view.mergeSha !== previous.mergeSha ||
          view.revision < previous.revision ||
          (view.revision === previous.revision && !sameView(view, previous))))
    ) {
      return publish({ phase: "stale", operationId: operationId ?? view.operationId });
    }
    latest = view;
    publish({
      phase: unanswered ? "unknown" : "ready",
      operationId: view.operationId,
      view,
      nothingRequested,
      ...(canRequest && view.leg !== "rollback"
        ? {
            request: {
              connection: "runway",
              tool: "relay_release_request",
              arguments: { planDigest: view.planDigest, leg: view.leg },
            },
          }
        : {}),
    });
  }
  const lookup = async (text: string) => {
    if (state.phase === "loading") return;
    // Both IDs are lowercase, and a phone keyboard may capitalize them.
    const id = text.trim().toLowerCase();
    const input = read(id);
    if (!input) return publish({ phase: "invalid" });
    await run(input, input.action === "read" ? id : undefined);
  };
  const refresh = () => lookup(state.operationId ?? "");
  return {
    snapshot: () => state,
    subscribe: (change: () => void) => {
      listeners.add(change);
      return () => {
        listeners.delete(change);
      };
    },
    lookup,
    refresh,
    /** Fetches what a person must see. Nothing is sent until they confirm it. */
    request: async () => {
      if (!state.request) return;
      asked = state;
      await run({ action: "prepare", call: state.request }, state.operationId);
    },
    cancel: () => {
      if (state.phase === "confirm") publish(asked);
    },
    /**
     * Back to the lookup field. The next answer starts afresh, so a conflicting status can't stick.
     * A write that was never answered is still remembered.
     */
    reset: () => {
      if (state.phase === "loading") return;
      latest = undefined;
      publish({ phase: "idle" });
    },
    confirm: async () => {
      const { confirmation } = state;
      if (confirmation) {
        await run(
          { action: "confirm", id: confirmation.id },
          confirmation.operationId ?? undefined,
        );
      }
    },
    async copyReviewId(copy: (id: string) => void) {
      const id = state.view?.reviewRequestId;
      if (!id) return;
      await refresh();
      if (listeners.size && state.view?.reviewRequestId === id) copy(id);
    },
  };
}

/**
 * One tracker per environment, kept outside the screen. Losing the connection takes the screen's
 * rows away, and an unknown outcome must still be there afterwards.
 */
export function releaseTrackers(
  send: (environmentId: EnvironmentId, input: GmackoReleaseCallInput) => Promise<Reply>,
) {
  const kept = new Map<EnvironmentId, ReturnType<typeof createReleaseTracker>>();
  return (environmentId: EnvironmentId) => {
    const tracker =
      kept.get(environmentId) ?? createReleaseTracker((input) => send(environmentId, input));
    kept.set(environmentId, tracker);
    return tracker;
  };
}

const phases = {
  idle: msg("Enter a merge SHA to inspect a plan or an operation ID to continue on this machine."),
  invalid: msg("Enter a full 40-character merge SHA or a Runway operation ID."),
  loading: msg("Checking Runway…"),
  unknown: msg(
    "Outcome unknown. This may have been requested, so T3 Code won't send it again. Check status later.",
  ),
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
  const { view, confirmation } = state;
  const review = view?.reviewRequestId !== undefined;
  const ended =
    view?.decision === "denied" || view?.decision === "expired" || view?.execution === "failed";
  const checking = view?.leg === "rollback" && !view.compatible && !ended;
  const problem =
    state.error === undefined
      ? null
      : (relayEnrollmentProblem(state.error, m) ??
        m(msg("This machine didn't answer. Check its connection and try again.")));
  const notice =
    state.phase === "failed"
      ? problem
      : state.phase !== "ready" && state.phase !== "confirm"
        ? [
            problem,
            state.unsettled && state.phase !== "unknown" ? m(phases.unknown) : null,
            m(phases[state.phase]),
          ]
            .filter((line) => line !== null)
            .join("\n")
        : state.nothingRequested
          ? m(
              msg(
                "Runway reports that nothing was requested. Look up the merge SHA again to send a new request.",
              ),
            )
          : checking
            ? m(
                msg(
                  "Verify is still checking that the older version can be restored. Check status later.",
                ),
              )
            : view?.decision === "pending" && !review
              ? m(msg("Review handoff on hold. Check status later."))
              : null;
  const outcome = view
    ? ([
        [m(msg("Decision")), m(labels[view.decision])],
        [m(msg("Execution")), m(labels[view.execution])],
        [
          m(msg("Delivery")),
          view.delivery === "pending" ? m(msg("Awaiting receipts")) : m(labels[view.delivery]),
        ],
      ] as const)
    : [];
  return {
    title: m(msg("Relay release")),
    target: ["gmackie/t3code · custom-local · gmacko-relay", ...(view ? [view.stage] : [])].join(
      " · ",
    ),
    input: m(msg("Merge SHA or operation ID")),
    lookup: m(msg("Look up release")),
    refresh: m(msg("Check status")),
    request: m(msg("Request review")),
    copy: m(msg("Copy review request ID")),
    copyOperation: m(msg("Copy operation ID")),
    /** The way back to the lookup field once a release is shown. */
    another:
      state.operationId !== undefined && state.phase !== "confirm" && state.phase !== "loading"
        ? m(msg("Look up another release"))
        : null,
    busy: state.phase === "loading",
    canRequest: state.request !== undefined,
    notice,
    /** The outcome isn't known or can't be trusted, so this is more than a hint. */
    warning: state.unsettled === true || state.phase === "unknown" || state.phase === "stale",
    /** What a screen reader should say when this changes. */
    announcement:
      notice ??
      (confirmation
        ? m(msg("Send this request to Runway?"))
        : outcome.map((row) => row.join(": ")).join("\n")),
    rows: view
      ? ([
          ...outcome,
          [m(msg("Release step")), m(labels[view.leg])],
          ...(view.leg === "rollback"
            ? [
                [
                  m(msg("Rollback check, as the Portal reported it")),
                  view.compatible
                    ? m(msg("The older version can be restored"))
                    : checking
                      ? m(msg("Still being checked"))
                      : m(msg("Not confirmed")),
                ] as const,
              ]
            : []),
          ...(view.deploymentId !== undefined && view.versionId !== undefined
            ? [
                [m(msg("Deployment ID, as the Portal reported it")), view.deploymentId] as const,
                [m(msg("Version ID, as the Portal reported it")), view.versionId] as const,
              ]
            : []),
          [m(msg("Merge SHA")), view.mergeSha],
          [m(msg("Plan digest")), view.planDigest],
          [m(msg("Revision")), String(view.revision)],
          [
            m(msg("Last observed")),
            DateTime.toDateUtc(DateTime.makeUnsafe(view.observedAt)).toLocaleString(),
          ],
        ] as const)
      : [],
    confirm: confirmation && {
      title: m(msg("Send this request to Runway?")),
      rows: [
        [m(msg("Tool")), confirmation.tool],
        ...confirmation.values.map(({ name, value }) => [name, value] as const),
        ...(confirmation.operationId === null
          ? []
          : [[m(msg("Operation ID")), confirmation.operationId] as const]),
        ...(confirmation.mergeSha === null
          ? []
          : [[m(msg("Merge SHA, as the Portal reported it")), confirmation.mergeSha] as const]),
        [m(msg("Target")), confirmation.target],
        [m(msg("Machine")), confirmation.machineId],
        [m(msg("Policy revision")), confirmation.revision],
        [
          m(msg("Confirm before")),
          DateTime.toDateUtc(DateTime.makeUnsafe(confirmation.expiresAt)).toLocaleTimeString(),
        ],
      ] as ReadonlyArray<readonly [string, string]>,
      note:
        confirmation.tool === "relay_rollback_request"
          ? m(
              msg(
                "T3 Code can't check which version these IDs name, and they could be false. The rollback itself is decided in Gmacko.",
              ),
            )
          : m(
              msg(
                "T3 Code can't check that the plan digest belongs to this merge. The release itself is decided in Gmacko.",
              ),
            ),
      send: m(msg("Send request")),
      cancel: m(msg("Cancel")),
    },
    operation: m(msg("Operation ID")),
    review: view?.reviewRequestId
      ? {
          label: m(msg("Review request ID")),
          id: view.reviewRequestId,
          help:
            view.stage === "staging"
              ? m(
                  msg(
                    "Paste this ID into Gmacko Staging, under Approvals → Review a Runway release.",
                  ),
                )
              : m(msg("Give this ID to the person who reviews production releases.")),
        }
      : null,
  };
}
