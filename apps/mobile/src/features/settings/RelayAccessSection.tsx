import { useAtomValue } from "@effect/atom-react";
import {
  relayEnrollmentPresentation,
  relayEnrollmentProblem,
} from "@t3tools/client-runtime/relay-enrollment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type RelayEnrollmentAction } from "@t3tools/contracts/relayEnrollment";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

/** This machine's own relay enrollment. Hidden while the machine has none configured. */
export function RelayAccessSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.relayEnrollment({ environmentId, input: {} }),
  );
  const allowed = useAtomValue(serverEnvironment.relayEnrollmentAct.permissionAtom(environmentId));
  const act = useAtomCommand(serverEnvironment.relayEnrollmentAct, { reportFailure: false });
  const [busy, setBusy] = useState<RelayEnrollmentAction["action"] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const state = query.data;
  const unreadable = relayEnrollmentProblem(query.failure, m);
  if (!state) {
    return unreadable ? (
      <SettingsSection title={gt`Relay access`}>
        <ListRowLayout label={unreadable} />
      </SettingsSection>
    ) : null;
  }
  const ui = relayEnrollmentPresentation(state, m);

  async function run(input: RelayEnrollmentAction) {
    if (busy) return;
    setBusy(input.action);
    setFailed(null);
    const result = await act({ environmentId, input });
    setBusy(null);
    if (result._tag === "Failure") {
      setFailed(
        relayEnrollmentProblem(squashAtomCommandFailure(result), m) ??
          formatEnvironmentQueryError(result.cause, m),
      );
    }
  }

  const problem = failed ?? ui.warning;
  return (
    <SettingsSection title={ui.title}>
      {ui.code ? (
        <ListRowLayout
          label={ui.code.label}
          description={ui.code.help}
          meta={
            <AppText selectable className="pt-1 text-2xl font-t3-bold text-foreground">
              {ui.code.value}
            </AppText>
          }
        />
      ) : null}
      {problem ? <Problem text={problem} /> : null}
      {ui.rows.map(([label, value]) => (
        <ListRowLayout key={label} label={label} description={value} />
      ))}
      {allowed ? (
        ui.actions.map(({ action, label }) => (
          <ListActionRow
            key={action}
            label={label}
            tone={action === "revoke" ? "danger" : "default"}
            loading={busy === action}
            disabled={busy !== null}
            onPress={() => {
              if (action !== "revoke") return void run({ action });
              Dialog.confirm({
                title: ui.confirmRevoke.title,
                message: ui.confirmRevoke.message,
                confirmText: ui.confirmRevoke.confirm,
                destructive: true,
                onConfirm: () => void run({ action }),
              });
            }}
          />
        ))
      ) : (
        <ListRowLayout label={ui.readOnly} />
      )}
      {allowed ? (
        <RunwayIds
          key={ui.runway.saved}
          ui={ui.runway}
          busy={busy !== null}
          save={(ids) => void run({ action: "saveRunway", ...ids })}
        />
      ) : null}
    </SettingsSection>
  );
}

function Problem({ text }: { readonly text: string }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the message to VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
  }, [text]);
  return (
    <AppText
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="px-4 py-2 text-danger-foreground"
    >
      {text}
    </AppText>
  );
}

function RunwayIds({
  ui,
  busy,
  save,
}: {
  readonly ui: ReturnType<typeof relayEnrollmentPresentation>["runway"];
  readonly busy: boolean;
  readonly save: (ids: { readonly directClientId: string; readonly directGrantId: string }) => void;
}) {
  const [editing, setEditing] = useState(ui.saved === null);
  const [clientId, setClientId] = useState("");
  const [grantId, setGrantId] = useState("");
  if (!editing) {
    return (
      <>
        <ListRowLayout label={ui.title} description={ui.saved ?? ""} />
        <ListActionRow label={ui.change} disabled={busy} onPress={() => setEditing(true)} />
      </>
    );
  }
  return (
    <>
      <ListRowLayout label={ui.title} description={ui.help} />
      <View className="gap-2 px-4 pt-3">
        {(
          [
            [ui.clientLabel, clientId, setClientId],
            [ui.grantLabel, grantId, setGrantId],
          ] as const
        ).map(([label, value, onChange]) => (
          <View className="gap-1" key={label}>
            <AppText textRole="footnote" className="text-foreground-muted">
              {label}
            </AppText>
            <TextInput
              accessibilityLabel={label}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={128}
              editable={!busy}
              value={value}
              onChangeText={onChange}
              className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            />
          </View>
        ))}
      </View>
      <ListActionRow
        label={ui.save}
        disabled={busy || !clientId.trim() || !grantId.trim()}
        onPress={() => save({ directClientId: clientId.trim(), directGrantId: grantId.trim() })}
      />
    </>
  );
}
