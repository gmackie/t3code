import { useAtomValue } from "@effect/atom-react";
import { createHistoryReader, historyLines } from "@t3tools/client-runtime/history";
import { managedRelaySessionAtom, requestManagedHistory } from "@t3tools/client-runtime/relay";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useState, useSyncExternalStore } from "react";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { loadHistorySeed } from "../../cloud/historySeed";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";

export function SavedHistory({
  environment,
}: {
  readonly environment: RelayClientEnvironmentRecord;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  const { environmentId, environmentPublicKey } = environment;
  if (!session || !environmentPublicKey) return null;
  return (
    <HistoryPanel
      key={session.accountId + environmentId + environmentPublicKey}
      session={session}
      environmentId={environmentId}
      environmentPublicKey={environmentPublicKey}
    />
  );
}

function HistoryDeviceKey({ value }: { value: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy` }),
  });
  return (
    <div className="flex w-full flex-col items-start gap-3 rounded-lg border bg-muted/30 p-3 sm:flex-row">
      <code dir="ltr" className="min-w-0 select-all break-all sm:flex-1">
        {value}
      </code>
      <Button size="xs" variant="outline" onClick={() => copyToClipboard(value, undefined)}>
        {isCopied ? <CheckIcon /> : <CopyIcon />}
        {isCopied ? gt`Copied` : gt`Copy device key`}
      </Button>
    </div>
  );
}

function HistoryPanel({
  session,
  environmentId,
  environmentPublicKey,
}: {
  session: import("@t3tools/client-runtime/relay").ManagedRelaySession;
  environmentId: RelayClientEnvironmentRecord["environmentId"];
  environmentPublicKey: string;
}) {
  const m = useMessages();
  const [reader] = useState(() =>
    createHistoryReader({
      audience: {
        environmentId,
        hostKey: environmentPublicKey,
        owner: session.accountId,
      },
      loadSeed: loadHistorySeed,
      random: () => crypto.getRandomValues(new Uint8Array(32)),
      now: () => Date.now(),
      send: async (payload) => {
        const result = await runtime.runPromiseExit(
          requestManagedHistory(appAtomRegistry, { session, payload, environmentId }),
        );
        if (result._tag !== "Success") throw new Error("History unavailable.");
        return result.value;
      },
    }),
  );
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot);
  const lines = historyLines(reader, view, m, () => navigator.clipboard.readText());
  return (
    <div
      className="mt-2 flex max-h-96 flex-col items-start gap-2 overflow-auto text-xs leading-5"
      aria-live="polite"
    >
      {lines.map((line) =>
        line.activate ? (
          <InlineButton key={line.key} onClick={line.activate}>
            {line.text}
          </InlineButton>
        ) : line.copy ? (
          <HistoryDeviceKey key={line.key} value={line.text} />
        ) : (
          <div className="select-text whitespace-pre-wrap break-all" key={line.key}>
            {line.text}
          </div>
        ),
      )}
    </div>
  );
}
