import { useAtomValue } from "@effect/atom-react";
import { createReleaseTracker, releasePresentation } from "@t3tools/client-runtime/gmacko-portal";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ConfirmRow, FieldRow, TextBlock } from "./controls.tsx";

/** Hidden, like relay access, while the machine has no relay set up. */
export function GmackoReleaseSection(props: { readonly environmentId: EnvironmentId }) {
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(props.environmentId));
  const relay = useAtomValue(
    serverEnvironment.relayEnrollment({ environmentId: props.environmentId, input: {} }),
  );
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  return allowed && setUp ? (
    <ReleaseSection key={props.environmentId} environmentId={props.environmentId} />
  ) : null;
}

function ReleaseSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const [text, setText] = useState("");
  const [tracker] = useState(() =>
    createReleaseTracker(async (input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.gmackoRelease,
        { environmentId, input },
        { reportFailure: false },
      );
      return result._tag === "Success"
        ? { value: result.value }
        : { error: squashAtomCommandFailure(result) };
    }),
  );
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  const ui = releasePresentation(state, m);
  return (
    <GroupedSection title={ui.title} footer={ui.target}>
      {state.operationId === undefined ? (
        <FieldRow placeholder={ui.input} defaultValue="" onChange={setText} />
      ) : (
        <TextBlock title={ui.operation} lines={[state.operationId]} />
      )}
      {state.operationId === undefined ? (
        <ActionRow
          icon="magnifyingglass"
          title={ui.lookup}
          busy={ui.busy}
          disabled={text.trim() === ""}
          onPress={() => void tracker.lookup(text)}
        />
      ) : null}
      {ui.notice === null ? null : <TextBlock lines={[ui.notice]} />}
      {ui.confirm ? <TextBlock title={ui.confirm.title} lines={[ui.confirm.note]} /> : null}
      {ui.confirm?.rows.map(([label, value]) => (
        <TextBlock key={label} title={label} lines={[value]} />
      ))}
      {ui.confirm ? (
        <ConfirmRow
          icon="checkmark.circle"
          title={ui.confirm.send}
          confirmTitle={ui.confirm.title}
          onConfirm={() => void tracker.confirm()}
        />
      ) : null}
      {ui.confirm ? (
        <ActionRow icon="xmark" title={ui.confirm.cancel} onPress={tracker.cancel} />
      ) : null}
      {ui.rows.map(([label, value]) => (
        <TextBlock key={label} title={label} lines={[value]} />
      ))}
      {ui.review === null ? null : (
        <TextBlock title={ui.review.label} lines={[ui.review.id, ui.review.help]} />
      )}
      {ui.review === null ? null : (
        <ActionRow
          icon="doc.on.doc"
          title={ui.copy}
          disabled={ui.busy}
          onPress={() => void tracker.copyReviewId(copyText)}
        />
      )}
      {state.operationId === undefined || ui.confirm ? null : (
        <ActionRow
          icon="arrow.clockwise"
          title={ui.refresh}
          busy={ui.busy}
          onPress={() => void tracker.refresh()}
        />
      )}
      {ui.canRequest ? (
        <ActionRow
          icon="checkmark.circle"
          title={ui.request}
          onPress={() => void tracker.request()}
        />
      ) : null}
    </GroupedSection>
  );
}
