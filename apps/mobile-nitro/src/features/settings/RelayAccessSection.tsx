import { useAtomValue } from "@effect/atom-react";
import {
  relayEnrollmentPresentation,
  relayEnrollmentProblem,
} from "@t3tools/client-runtime/relay-enrollment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type RelayEnrollmentAction } from "@t3tools/contracts/relayEnrollment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ConfirmRow, FieldRow, TextBlock } from "./controls.tsx";

const icons = {
  refresh: "arrow.clockwise",
  request: "paperplane",
  replaceKey: "key",
  cancel: "xmark",
  openSession: "play",
  endSession: "stop",
  revoke: "trash",
} as const satisfies Record<Exclude<RelayEnrollmentAction["action"], "saveRunway">, string>;

/** Owned by the page, like {@link useGmackoRelease}, so scrolling away keeps a failure and typed IDs. */
export function useRelayAccess(environmentId: EnvironmentId) {
  const m = useMessages();
  const [busy, setBusy] = useState<RelayEnrollmentAction["action"] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  const run = async (input: RelayEnrollmentAction) => {
    setBusy(input.action);
    setFailed(null);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.relayEnrollmentAct,
      { environmentId, input },
      { reportFailure: false },
    );
    setBusy(null);
    if (outcome._tag === "Failure") {
      setFailed(
        relayEnrollmentProblem(squashAtomCommandFailure(outcome), m) ??
          m(msg("The environment request failed.")),
      );
    } else if (input.action === "saveRunway") {
      setDraft(null);
    }
  };
  return { busy, failed, draft, setDraft, run };
}

const EMPTY_DRAFT: Draft = { clientId: "", grantId: "" };

type Draft = { readonly clientId: string; readonly grantId: string };
type Access = ReturnType<typeof useRelayAccess>;

/** This machine's own relay enrollment. Hidden while the machine has none configured. */
export function RelayAccessSection(props: {
  readonly environmentId: EnvironmentId;
  readonly access: Access;
}) {
  const { environmentId } = props;
  const { busy, failed, run } = props.access;
  const m = useMessages();
  const result = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const allowed = useAtomValue(serverEnvironment.relayEnrollmentAct.permissionAtom(environmentId));

  const state = AsyncResult.getOrElse(result, () => null);
  if (state === null) {
    const unreadable =
      result._tag === "Failure" ? relayEnrollmentProblem(Cause.squash(result.cause), m) : null;
    return unreadable === null ? null : (
      <GroupedSection title={m(msg("Relay access"))}>
        <TextBlock tone="danger" lines={[unreadable]} />
      </GroupedSection>
    );
  }
  const ui = relayEnrollmentPresentation(state, m);

  const problem = failed ?? ui.warning;
  return (
    <GroupedSection title={ui.title}>
      {ui.code === null ? null : (
        <TextBlock title={`${ui.code.label}: ${ui.code.value}`} lines={[ui.code.help]} />
      )}
      {problem === null ? null : <TextBlock tone="danger" lines={[problem]} />}
      {ui.rows.map(([label, value]) => (
        <TextBlock key={label} title={label} lines={[value]} />
      ))}
      {allowed ? null : <TextBlock lines={[ui.readOnly]} />}
      {allowed
        ? ui.actions.map(({ action, label }) =>
            action === "revoke" ? (
              <ConfirmRow
                key={action}
                icon={icons[action]}
                title={label}
                confirmTitle={ui.confirmRevoke.title}
                message={ui.confirmRevoke.message}
                disabled={busy !== null}
                destructive
                onConfirm={() => void run({ action })}
              />
            ) : (
              <ActionRow
                key={action}
                icon={icons[action]}
                title={label}
                busy={busy === action}
                disabled={busy !== null}
                onPress={() => void run({ action })}
              />
            ),
          )
        : null}
      {allowed ? <RunwayIds ui={ui.runway} access={props.access} /> : null}
    </GroupedSection>
  );
}

function RunwayIds(props: {
  readonly ui: ReturnType<typeof relayEnrollmentPresentation>["runway"];
  readonly access: Access;
}) {
  const { ui, access } = props;
  const { setDraft } = access;
  const busy = access.busy !== null;
  const draft = access.draft ?? (ui.saved === null ? EMPTY_DRAFT : null);
  if (draft === null) {
    return (
      <>
        <TextBlock title={ui.title} lines={[ui.saved]} />
        <ActionRow
          icon="pencil"
          title={ui.change}
          disabled={busy}
          onPress={() => setDraft(EMPTY_DRAFT)}
        />
      </>
    );
  }
  const change = (next: Partial<Draft>) =>
    setDraft((current) => ({ ...(current ?? EMPTY_DRAFT), ...next }));
  const directClientId = draft.clientId.trim();
  const directGrantId = draft.grantId.trim();
  return (
    <>
      <TextBlock title={ui.title} lines={[ui.help]} />
      <FieldRow
        placeholder={ui.clientLabel}
        defaultValue={draft.clientId}
        onChange={(clientId) => change({ clientId })}
      />
      <FieldRow
        placeholder={ui.grantLabel}
        defaultValue={draft.grantId}
        onChange={(grantId) => change({ grantId })}
      />
      <ActionRow
        icon="checkmark.circle"
        title={ui.save}
        disabled={busy || !directClientId || !directGrantId}
        onPress={() => void access.run({ action: "saveRunway", directClientId, directGrantId })}
      />
    </>
  );
}
