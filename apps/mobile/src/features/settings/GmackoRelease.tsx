import { useAtomValue } from "@effect/atom-react";
import {
  GMACKO_PORTAL_NAME,
  releasePresentation,
  releaseTrackers,
} from "@t3tools/client-runtime/gmacko-portal";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./components/SettingsSection";

const releaseTracker = releaseTrackers(async (environmentId, input) => {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.gmackoRelease,
    { environmentId, input },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? { value: result.value }
    : { error: squashAtomCommandFailure(result) };
});

/**
 * Hidden, like relay access, while the machine has no relay set up or its Portal can't be used.
 * A warning stays either way, because the request may have been sent.
 */
export function GmackoRelease({
  environmentId,
  available,
}: {
  readonly environmentId: EnvironmentId;
  readonly available: boolean;
}) {
  const m = useMessages();
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(environmentId));
  const relay = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  const tracker = releaseTracker(environmentId);
  const { warning } = releasePresentation(
    useSyncExternalStore(tracker.subscribe, tracker.snapshot),
    m,
  );
  return allowed && (warning || (available && setUp)) ? (
    <ReleaseRows key={environmentId} environmentId={environmentId} />
  ) : null;
}

/** What was last known about a release while its machine can't be reached. */
export function OfflineRelease({
  environmentId,
  inline,
}: {
  readonly environmentId: EnvironmentId;
  readonly inline?: boolean;
}) {
  const tracker = releaseTracker(environmentId);
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  if (state.operationId === undefined) return null;
  const rows = <ReleaseRows key={environmentId} environmentId={environmentId} offline />;
  return inline ? rows : <SettingsSection title={GMACKO_PORTAL_NAME}>{rows}</SettingsSection>;
}

function ReleaseRows({
  environmentId,
  offline = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly offline?: boolean;
}) {
  const m = useMessages();
  const machine = useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry
    .target.label;
  const tracker = releaseTracker(environmentId);
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  const [open, setOpen] = useState(state.phase !== "idle");
  const [text, setText] = useState("");
  const ui = releasePresentation(state, m);
  const { confirm, announcement } = ui;
  const { operationId } = state;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces a new result or warning to the screen reader
  useEffect(() => {
    if (open && announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [open, announcement]);
  async function send() {
    await tracker.confirm();
    const sent = releasePresentation(tracker.snapshot(), m);
    // The confirmation's rows are gone, which can leave the warning scrolled out of sight.
    if (sent.warning && sent.notice) {
      Dialog.alert([sent.title, machine].filter(Boolean).join(" · "), sent.notice);
    }
  }
  return (
    <>
      <ListActionRow
        icon={open ? "chevron.up" : "chevron.down"}
        label={ui.title}
        description={ui.target}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <>
          {operationId ? (
            <>
              <ListRowLayout label={ui.operation} description={operationId} />
              <ListActionRow
                icon="doc.on.doc"
                label={ui.copyOperation}
                onPress={() => copyTextWithHaptic(operationId)}
              />
            </>
          ) : (
            <>
              <View className="gap-2 px-4 pt-3">
                <AppText textRole="footnote" className="text-foreground-muted">
                  {ui.input}
                </AppText>
                <TextInput
                  accessibilityLabel={ui.input}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={128}
                  editable={!ui.busy}
                  value={text}
                  onChangeText={setText}
                  className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
                />
              </View>
              <ListActionRow
                icon="magnifyingglass"
                label={ui.lookup}
                loading={ui.busy}
                disabled={!text.trim()}
                onPress={() => void tracker.lookup(text)}
              />
            </>
          )}
          {ui.notice ? (
            <AppText
              accessibilityRole={ui.warning ? "alert" : undefined}
              textRole="footnote"
              className={
                ui.warning ? "px-4 py-2 text-danger-foreground" : "px-4 py-2 text-foreground-muted"
              }
            >
              {ui.notice}
            </AppText>
          ) : null}
          {confirm ? (
            <>
              <AppText className="px-4 pt-3 font-t3-medium text-foreground">
                {confirm.title}
              </AppText>
              {confirm.rows.map(([label, value]) => (
                <ListRowLayout key={label} label={label} description={value} />
              ))}
              <AppText textRole="footnote" className="px-4 py-2 text-foreground-muted">
                {confirm.note}
              </AppText>
              <ListActionRow
                icon="checkmark.circle"
                label={confirm.send}
                disabled={offline}
                onPress={() =>
                  Dialog.confirm({
                    title: confirm.title,
                    message: confirm.rows.map(([label, value]) => `${label}: ${value}`).join("\n"),
                    confirmText: confirm.send,
                    onConfirm: () => void send(),
                  })
                }
              />
              <ListActionRow icon="xmark" label={confirm.cancel} onPress={tracker.cancel} />
            </>
          ) : null}
          {ui.rows.map(([label, value]) => (
            <ListRowLayout key={label} label={label} description={value} />
          ))}
          {ui.review ? (
            <>
              <ListRowLayout label={ui.review.label} description={ui.review.id} />
              <AppText textRole="footnote" className="px-4 py-2 text-foreground-muted">
                {ui.review.help}
              </AppText>
              <ListActionRow
                icon="doc.on.doc"
                label={ui.copy}
                disabled={ui.busy || offline}
                onPress={() => void tracker.copyReviewId(copyTextWithHaptic)}
              />
            </>
          ) : null}
          {operationId && !confirm && !offline ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={ui.refresh}
              loading={ui.busy}
              onPress={() => void tracker.refresh()}
            />
          ) : null}
          {ui.canRequest && !offline ? (
            <ListActionRow
              icon="checkmark.circle"
              label={ui.request}
              onPress={() => void tracker.request()}
            />
          ) : null}
          {ui.another && !offline ? (
            <ListActionRow icon="magnifyingglass" label={ui.another} onPress={tracker.reset} />
          ) : null}
        </>
      ) : null}
    </>
  );
}
