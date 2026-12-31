import { prompt } from "../../ui/uikit.ts";
import { useAtomValue } from "@effect/atom-react";
import { createHistoryReader, historyLines } from "@t3tools/client-runtime/history";
import { managedRelaySessionAtom, requestManagedHistory } from "@t3tools/client-runtime/relay";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useMemo, useSyncExternalStore } from "react";
import { HISTORY_SEED, secureHistorySeed } from "@t3tools/client-runtime/history";
import type { HistoryRequest } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Text, View } from "nitro-ui-renderer";

import { relayAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { t3Platform, copyText } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const request = createRuntimeCommand(relayAtomRuntime, {
  label: "nitro:managed-relay:history",
  concurrency: { mode: "serial", key: (input: HistoryRequest) => input.environmentId },
  execute: (input: HistoryRequest, registry) => requestManagedHistory(registry, input),
});
const loadHistorySeed = () =>
  secureHistorySeed({
    get: async () => t3Platform().getSecureItem(HISTORY_SEED),
    set: async (value) => t3Platform().setSecureItem(HISTORY_SEED, value),
    random: () => new Uint8Array(t3Platform().randomBytes(32)),
  });

export function SavedHistory({
  environment,
}: {
  readonly environment: RelayClientEnvironmentRecord;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  const { environmentId, environmentPublicKey } = environment;
  const m = useMessages();
  const theme = useTheme();
  const reader = useMemo(
    () =>
      createHistoryReader({
        audience: {
          environmentId,
          hostKey: environmentPublicKey ?? "",
          owner: session?.accountId ?? "",
        },
        loadSeed: loadHistorySeed,
        random: () => crypto.getRandomValues(new Uint8Array(32)),
        now: () => Date.now(),
        send: async (payload) => {
          if (!session || !environmentPublicKey) return null;
          const result = await runAtomCommand(
            appAtomRegistry,
            request,
            { session, payload, environmentId },
            { reportFailure: false },
          );
          if (result._tag !== "Success") throw new Error("History unavailable.");
          return result.value;
        },
      }),
    [session, environmentId, environmentPublicKey],
  );
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot);
  if (!session || !environmentPublicKey) return null;
  const lines = historyLines(reader, view, m, (title) =>
    prompt({ title, initialValue: "", confirmText: title, placeholder: "t3-thread://v2/…" }),
  );
  return (
    <View layout={{ paddingHorizontal: 24, gap: 8 }}>
      {lines.map((line) => {
        const body = (
          <Text
            key={line.key}
            fontSize={14}
            numberOfLines={0}
            color={line.activate ? theme.clerkForeground : theme.clerkForegroundMuted}
          >
            {line.text}
          </Text>
        );
        return line.activate || line.copy ? (
          <Pressable
            key={line.key}
            onPress={line.activate ?? (() => copyText(line.text))}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            {body}
          </Pressable>
        ) : (
          body
        );
      })}
    </View>
  );
}
