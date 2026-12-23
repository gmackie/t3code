import { useAtomValue } from "@effect/atom-react";
import {
  relayEnrollmentPresentation,
  relayEnrollmentProblem,
} from "@t3tools/client-runtime/relay-enrollment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RelayEnrollmentAction } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** This machine's own relay enrollment. Hidden while the machine has none configured. */
export function RelayAccessSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.relayEnrollment({ environmentId, input: {} }),
    m,
  );
  const allowed = useAtomValue(serverEnvironment.relayEnrollmentAct.permissionAtom(environmentId));
  const act = useAtomCommand(serverEnvironment.relayEnrollmentAct, { reportFailure: false });
  const [busy, setBusy] = useState<RelayEnrollmentAction["action"] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const unreadable = relayEnrollmentProblem(query.failure, m);
  if (!query.data) {
    return unreadable ? (
      <SettingsSection title={gt`Relay access`}>
        <SettingsRow title={gt`Relay access`} status={<span role="alert">{unreadable}</span>} />
      </SettingsSection>
    ) : null;
  }
  const ui = relayEnrollmentPresentation(query.data, m);

  async function run(action: RelayEnrollmentAction["action"]) {
    if (busy) return;
    if (action === "revoke") {
      const { title, message } = ui.confirmRevoke;
      const confirmed = await ensureLocalApi().dialogs.confirm(`${title}\n${message}`, {
        variant: "destructive",
      });
      if (!confirmed) return;
    }
    setBusy(action);
    setFailed(null);
    const result = await act({ environmentId, input: { action } });
    setBusy(null);
    if (result._tag === "Failure") {
      setFailed(
        relayEnrollmentProblem(squashAtomCommandFailure(result), m) ??
          formatEnvironmentQueryError(result.cause, m),
      );
    }
  }

  return (
    <SettingsSection title={ui.title}>
      {ui.code ? (
        <SettingsRow
          title={ui.code.label}
          description={ui.code.help}
          control={
            <code className="select-text text-lg font-semibold tracking-wider">
              {ui.code.value}
            </code>
          }
        />
      ) : null}
      <SettingsRow
        title={
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5" aria-live="polite">
            {ui.rows.map(([label, value]) => (
              <div className="contents" key={label}>
                <dt className="font-normal text-muted-foreground">{label}</dt>
                <dd className="select-text font-normal wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        }
        status={
          ui.warning || failed ? (
            <span role="alert" className="text-destructive-foreground">
              {failed ?? ui.warning}
            </span>
          ) : allowed ? undefined : (
            ui.readOnly
          )
        }
      >
        {allowed ? (
          <div className="flex flex-wrap gap-2 py-3">
            {ui.actions.map(({ action, label }) => (
              <Button
                key={action}
                size="sm"
                variant={action === "revoke" ? "destructive-outline" : "outline"}
                disabled={busy !== null}
                aria-busy={busy === action}
                onClick={() => void run(action)}
              >
                {label}
              </Button>
            ))}
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
