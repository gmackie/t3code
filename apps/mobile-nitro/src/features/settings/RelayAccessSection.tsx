import { useAtomValue } from "@effect/atom-react";
import {
  relayEnrollmentPresentation,
  relayEnrollmentProblem,
} from "@t3tools/client-runtime/relay-enrollment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RelayEnrollmentAction } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ConfirmRow, TextBlock } from "./controls.tsx";

const icons = {
  refresh: "arrow.clockwise",
  request: "paperplane",
  replaceKey: "key",
  cancel: "xmark",
  openSession: "play",
  endSession: "stop",
  revoke: "trash",
} as const satisfies Record<RelayEnrollmentAction["action"], string>;

/** This machine's own relay enrollment. Hidden while the machine has none configured. */
export function RelayAccessSection(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const m = useMessages();
  const result = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const allowed = useAtomValue(serverEnvironment.relayEnrollmentAct.permissionAtom(environmentId));
  const [busy, setBusy] = useState<RelayEnrollmentAction["action"] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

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

  const run = async (action: RelayEnrollmentAction["action"]) => {
    setBusy(action);
    setFailed(null);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.relayEnrollmentAct,
      { environmentId, input: { action } },
      { reportFailure: false },
    );
    setBusy(null);
    if (outcome._tag === "Failure") {
      setFailed(
        relayEnrollmentProblem(squashAtomCommandFailure(outcome), m) ??
          m(msg("The environment request failed.")),
      );
    }
  };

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
                disabled={busy !== null}
                destructive
                onConfirm={() => void run(action)}
              />
            ) : (
              <ActionRow
                key={action}
                icon={icons[action]}
                title={label}
                busy={busy === action}
                disabled={busy !== null}
                onPress={() => void run(action)}
              />
            ),
          )
        : null}
    </GroupedSection>
  );
}
