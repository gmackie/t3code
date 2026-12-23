import { useAtomValue } from "@effect/atom-react";
import { createReleaseTracker, releasePresentation } from "@t3tools/client-runtime/gmacko-portal";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/** Hidden, like relay access, while the machine has no relay set up. */
export function GmackoRelease({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(environmentId));
  const relay = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  return allowed && setUp ? (
    <ReleaseRows key={environmentId} environmentId={environmentId} />
  ) : null;
}

function ReleaseRows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const command = useAtomCommand(serverEnvironment.gmackoRelease, { reportFailure: false });
  const [tracker] = useState(() =>
    createReleaseTracker(async (input) => {
      const result = await command({ environmentId, input });
      return result._tag === "Success"
        ? { value: result.value }
        : { error: squashAtomCommandFailure(result) };
    }),
  );
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  const ui = releasePresentation(state, m);
  const { confirm } = ui;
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
          {state.operationId ? (
            <ListRowLayout label={ui.operation} description={state.operationId} />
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
              accessibilityLiveRegion="polite"
              textRole="footnote"
              className="px-4 py-2 text-foreground-muted"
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
                onPress={() =>
                  Dialog.confirm({
                    title: confirm.title,
                    message: confirm.rows.map(([label, value]) => `${label}: ${value}`).join("\n"),
                    confirmText: confirm.send,
                    onConfirm: () => void tracker.confirm(),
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
                disabled={ui.busy}
                onPress={() => void tracker.copyReviewId(copyTextWithHaptic)}
              />
            </>
          ) : null}
          {state.operationId && !confirm ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={ui.refresh}
              loading={ui.busy}
              onPress={() => void tracker.refresh()}
            />
          ) : null}
          {ui.canRequest ? (
            <ListActionRow
              icon="checkmark.circle"
              label={ui.request}
              onPress={() => void tracker.request()}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
