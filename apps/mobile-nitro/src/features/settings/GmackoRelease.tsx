import { useAtomValue } from "@effect/atom-react";
import { releasePresentation, releaseTrackers } from "@t3tools/client-runtime/gmacko-portal";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ConfirmRow, FieldRow, TextBlock } from "./controls.tsx";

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

/** Owned by the page, not the section: the page's List recycles a row once it scrolls away. */
export function useGmackoRelease(environmentId: EnvironmentId) {
  const [text, setText] = useState("");
  const tracker = releaseTracker(environmentId);
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  return { text, setText, tracker, state };
}

type Release = ReturnType<typeof useGmackoRelease>;

/** Hidden while the machine has no relay set up. Offline, it keeps showing what was last known. */
export function GmackoReleaseSection(props: {
  readonly environmentId: EnvironmentId;
  readonly release: Release;
  readonly offline: boolean;
}) {
  const m = useMessages();
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(props.environmentId));
  const relay = useAtomValue(
    serverEnvironment.relayEnrollment({ environmentId: props.environmentId, input: {} }),
  );
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  const { warning } = releasePresentation(props.release.state, m);
  // A warning stays when relay access can't be read, because the request may have been sent.
  const shown = props.offline
    ? props.release.state.operationId !== undefined
    : allowed && (setUp || warning);
  return shown ? <ReleaseSection {...props.release} offline={props.offline} /> : null;
}

function ReleaseSection({
  text,
  setText,
  tracker,
  state,
  offline,
}: Release & { readonly offline: boolean }) {
  const m = useMessages();
  const ui = releasePresentation(state, m);
  const { operationId } = state;
  return (
    <GroupedSection title={ui.title} footer={ui.target}>
      {operationId === undefined ? (
        <FieldRow placeholder={ui.input} defaultValue={text} onChange={setText} />
      ) : (
        <TextBlock title={ui.operation} lines={[operationId]} />
      )}
      {operationId === undefined ? null : (
        <ActionRow
          icon="doc.on.doc"
          title={ui.copyOperation}
          onPress={() => copyText(operationId)}
        />
      )}
      {operationId === undefined ? (
        <ActionRow
          icon="magnifyingglass"
          title={ui.lookup}
          busy={ui.busy}
          disabled={text.trim() === ""}
          onPress={() => void tracker.lookup(text)}
        />
      ) : null}
      {ui.notice === null ? null : (
        <TextBlock lines={[ui.notice]} {...(ui.warning ? { tone: "danger" as const } : {})} />
      )}
      {ui.confirm ? <TextBlock title={ui.confirm.title} lines={[ui.confirm.note]} /> : null}
      {ui.confirm?.rows.map(([label, value]) => (
        <TextBlock key={label} title={label} lines={[value]} />
      ))}
      {ui.confirm ? (
        <ConfirmRow
          icon="checkmark.circle"
          title={ui.confirm.send}
          confirmTitle={ui.confirm.title}
          disabled={offline}
          cancelElsewhere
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
          disabled={ui.busy || offline}
          onPress={() => void tracker.copyReviewId(copyText)}
        />
      )}
      {operationId === undefined || ui.confirm || offline ? null : (
        <ActionRow
          icon="arrow.clockwise"
          title={ui.refresh}
          busy={ui.busy}
          onPress={() => void tracker.refresh()}
        />
      )}
      {ui.canRequest && !offline ? (
        <ActionRow
          icon="checkmark.circle"
          title={ui.request}
          onPress={() => void tracker.request()}
        />
      ) : null}
      {ui.another !== null && !offline ? (
        <ActionRow icon="magnifyingglass" title={ui.another} onPress={tracker.reset} />
      ) : null}
    </GroupedSection>
  );
}
