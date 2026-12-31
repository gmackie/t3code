import * as Clipboard from "expo-clipboard";
import { useAtomValue } from "@effect/atom-react";
import { createHistoryReader, historyLines } from "@t3tools/client-runtime/history";
import { managedRelaySessionAtom, requestManagedHistory } from "@t3tools/client-runtime/relay";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useMemo, useSyncExternalStore } from "react";
import { HISTORY_SEED, secureHistorySeed } from "@t3tools/client-runtime/history";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useMessages } from "gt-react-native";
import { Text, View, Pressable } from "react-native";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";

const loadHistorySeed = () =>
  secureHistorySeed({
    get: () => SecureStore.getItemAsync(HISTORY_SEED),
    set: (value) =>
      SecureStore.setItemAsync(HISTORY_SEED, value, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    random: () => ExpoCrypto.getRandomBytes(32),
  });

export function SavedHistory({
  environment,
}: {
  readonly environment: RelayClientEnvironmentRecord;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  const { environmentId, environmentPublicKey } = environment;
  const m = useMessages();
  const reader = useMemo(
    () =>
      createHistoryReader({
        audience: {
          environmentId,
          hostKey: environmentPublicKey ?? "",
          owner: session?.accountId ?? "",
        },
        loadSeed: loadHistorySeed,
        random: () => ExpoCrypto.getRandomBytes(32),
        now: () => Date.now(),
        send: async (payload) => {
          if (!session || !environmentPublicKey) return null;
          const result = await runtime.runPromiseExit(
            requestManagedHistory(appAtomRegistry, { session, payload, environmentId }),
          );
          if (result._tag !== "Success") throw new Error("History unavailable.");
          return result.value;
        },
      }),
    [session, environmentId, environmentPublicKey],
  );
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot);
  if (!session || !environmentPublicKey) return null;
  const lines = historyLines(reader, view, m, () => Clipboard.getStringAsync());
  return (
    <View className="px-6 py-2">
      {lines.map((line) =>
        line.activate ? (
          <Pressable
            key={line.key}
            accessibilityRole="button"
            className="min-h-11 justify-center"
            onPress={line.activate}
          >
            <Text className="text-base font-semibold text-clerk-foreground">{line.text}</Text>
          </Pressable>
        ) : (
          <Text key={line.key} selectable className="py-1 text-sm text-clerk-foreground-muted">
            {line.text}
          </Text>
        ),
      )}
    </View>
  );
}
