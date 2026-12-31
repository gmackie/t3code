import {
  type RelayEnrollmentAction,
  RelayEnrollmentError,
  type RelayEnrollmentFailure,
  type RelayEnrollmentState,
} from "@t3tools/contracts/relayEnrollment";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

type Action = Exclude<RelayEnrollmentAction["action"], "saveRunway">;

const requestStatus = {
  pending: msg("Waiting for approval"),
  declined: msg("Declined"),
  expired: msg("Request expired"),
  revoked: msg("Request withdrawn"),
};
const requestKind = {
  new: msg("Request"),
  renewal: msg("Renewal"),
  lostKey: msg("Key replacement"),
};
const accessStatus = {
  active: msg({ context: "relay access of a machine" })`Active`,
  expired: msg({ context: "relay access of a machine" })`Expired`,
  revoked: msg({ context: "relay access of a machine" })`Revoked`,
};
const keyMissing = msg(
  "This machine's key is missing from secure storage. If it was only lost, replace it here. The old key works until someone approves the new one. If it may have been stolen, ask an administrator to revoke it on Gatekeeper's approval page first, then ask for access.",
);
const writesOff = {
  production: msg("Off. T3 Code can only read production releases."),
  stagingRequests: msg(
    "Staging release requests only. Another program could copy this machine's key, so approve it for a few days at most.",
  ),
  secureEnclave: msg(
    "Off. This machine's key isn't in the Secure Enclave, so another program could copy it. T3 Code allows read tools only.",
  ),
  platform: msg(
    "Off. T3 Code can't yet keep this system's key where other programs can't copy it, so it allows read tools only.",
  ),
};
const problems: Record<RelayEnrollmentFailure, string> = {
  off: msg("Relay access isn't set up on this machine."),
  storage: msg(
    "This machine can't reach its secure storage. Unlock its system keychain and try again.",
  ),
  keyMissing,
  offline: msg("This machine couldn't reach Gatekeeper. Check its connection and try again."),
  clock: msg(
    "This machine's clock is wrong, so Gatekeeper refused. Correct the time and try again.",
  ),
  refused: msg("Gatekeeper refused this action."),
  late: msg("The message reached Gatekeeper too late. Try again."),
  conflict: msg("Gatekeeper can't accept this now. Cancel the request or try again later."),
  unavailable: msg("Gatekeeper isn't available. Try again later."),
  tooEarly: msg("This access can't be renewed yet."),
  notActive: msg("This machine has no active access."),
  ownPortal: msg(
    "This machine needs its own connection to the relay's Portal. The shared portal can't carry this machine's signature.",
  ),
  portalSignIn: msg("Sign in to this machine's own Portal connection, then try again."),
  portalConsent: msg("Connect the Portal to Gatekeeper first, then try again."),
  portalUnavailable: msg("The Portal isn't available. Try again later."),
  noRunwayGrant: msg("Add the two IDs from Runway's page first."),
  runwayMismatch: msg(
    "These IDs don't match the Runway this machine was set up for. Copy both from Runway's page again.",
  ),
  signInChanged: msg(
    "Someone signed in to the Portal again, so this access no longer works. Revoke it, then ask for access again.",
  ),
  runwayChanged: msg(
    "Runway's ID changed after this access was approved, so this access no longer works. Revoke it, then ask for access again.",
  ),
  callRefused: msg(
    "The relay refused this and didn't say why. The release may not exist. If someone connected Runway again, this access no longer works. Save Runway's new IDs in Relay access, revoke the access, then ask for it again. Otherwise, ask an administrator.",
  ),
  noSession: msg("Start a relay session on this machine first."),
  notAllowed: msg("This machine's access doesn't include that action."),
  planFirst: msg("Look up the merge SHA on this machine first."),
  rollbackOff: msg("Rollback requests are off for now."),
  alreadySent: msg("This was already sent and its outcome is unknown. Check status later."),
  alreadyRequested: msg(
    "This release step was already requested or has moved on. Check status to see where it is.",
  ),
  confirmAgain: msg("The confirmation expired. Request it again."),
  writesOff: msg(
    "This machine's setup asks for a write tool. Its key can be copied, so T3 Code allows read tools only.",
  ),
};
const labels = {
  refresh: msg("Check status"),
  resend: msg("Send request again"),
  ask: msg("Ask for access"),
  replaceKey: msg("Replace lost key"),
  renew: msg("Renew access"),
  cancel: msg("Cancel request"),
  openSession: msg("Start session"),
  endSession: msg("End session"),
  revoke: msg("Revoke access"),
};

const isRelayEnrollmentError = Schema.is(RelayEnrollmentError);

/** `null` for any other failure, such as a server that predates relay enrollment. */
export function relayEnrollmentProblem(error: unknown, m: M): string | null {
  return isRelayEnrollmentError(error) ? m(problems[error.reason]) : null;
}

const time = (at: number) => DateTime.toDateUtc(DateTime.makeUnsafe(at)).toLocaleString();

/** What every client shows for one machine, and the actions that apply to it now. */
export function relayEnrollmentPresentation(state: NonNullable<RelayEnrollmentState>, m: M) {
  const { request, access } = state;
  const pending = request?.status === "pending" ? request : null;
  const active = access?.status === "active" ? access : null;
  const usable = active !== null && !active.keyMissing ? active : null;

  const rows: Array<readonly [label: string, value: string]> = [
    [m(msg("Machine")), state.machineId],
  ];
  if (access) {
    rows.push([m(msg("Access")), m(accessStatus[access.status])]);
    if (active) {
      rows.push(
        [m(msg("Ends")), time(active.validUntil)],
        [m(msg("Can be renewed from")), time(active.renewFrom)],
        [m(msg("Tools")), active.tools.join(", ")],
        [
          m(msg({ context: "signed relay session of a machine" })`Session`),
          active.sessionExpiresAt === null
            ? m(msg("None"))
            : m(msg`Open until ${{ time: time(active.sessionExpiresAt) }}`),
        ],
      );
    }
  } else {
    rows.push([m(msg("Access")), m(msg("None"))]);
  }
  if (request) {
    rows.push([m(requestKind[request.kind]), m(requestStatus[request.status])]);
  }

  if (state.writesOff) rows.push([m(msg("Writes")), m(writesOff[state.writesOff])]);

  const actions: Array<{ readonly action: Action; readonly label: string }> = [];
  const add = (action: Action, label: keyof typeof labels) =>
    actions.push({ action, label: m(labels[label]) });
  if (pending && !pending.delivered) add("request", "resend");
  else if (pending || usable) add("refresh", "refresh");
  if (pending) add("cancel", "cancel");
  else if (usable === null) {
    if (active) add("replaceKey", "replaceKey");
    add("request", "ask");
  } else if (usable.canRenew) add("request", "renew");
  if (usable) {
    if (usable.sessionExpiresAt === null) add("openSession", "openSession");
    else add("endSession", "endSession");
    add("revoke", "revoke");
  }

  return {
    title: m(msg("Relay access")),
    rows,
    code: pending && {
      label: m(msg("Confirmation code")),
      value: pending.code,
      help: pending.delivered
        ? m(
            msg`Type this code on Gatekeeper's approval page before ${{ time: time(pending.expiresAt) }}.`,
          )
        : m(msg("Gatekeeper hasn't confirmed this request. Send it again.")),
    },
    warning:
      pending && !pending.codeMatches
        ? m(
            msg(
              "Gatekeeper reported a different code. Don't approve this request. Cancel it and tell an administrator.",
            ),
          )
        : active?.keyMissing && !pending
          ? m(keyMissing)
          : null,
    actions,
    runway: {
      title: m(msg("Runway connection")),
      help: m(
        msg(
          "Sign in to Runway in a browser, connect it once, and copy both IDs from its page. A change applies to the next request for access.",
        ),
      ),
      clientLabel: "directClientId",
      grantLabel: "directGrantId",
      saved: state.runwayGrantId,
      save: m(msg("Save IDs")),
      change: m(msg("Change IDs")),
    },
    readOnly: m(msg("This connection can view relay access but not change it.")),
    confirmRevoke: {
      title: m(msg("Revoke this machine's relay access?")),
      message: m(msg("It loses access at once. Getting it back needs a new request and approval.")),
      confirm: m(labels.revoke),
    },
  };
}
