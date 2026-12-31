import { useAtomValue } from "@effect/atom-react";
import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import * as Notifications from "expo-notifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { createEnvironmentCommand } from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { clearExpoPush, registerExpoPush } from "./expoPushHttp";
import {
  createDevicePushTokenSource,
  createExpoPushRegistration,
  type ExpoPushConnection,
} from "./expoPushRegistration";
import { runtime } from "../../lib/runtime";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { usesExpoPush } from "./capabilities";

export function expoPushProjectId(): string | null {
  const id: unknown = Constants.expoConfig?.extra?.eas?.projectId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

type Status = { readonly pending: boolean; readonly registered: number; readonly failed: number };
let status: Status = { pending: false, registered: 0, failed: 0 };
const listeners = new Set<() => void>();
function publishStatus(next: Status) {
  status = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export function useExpoPushStatus() {
  return useSyncExternalStore(subscribe, () => status);
}

const registerPush = createEnvironmentCommand(connectionAtomRuntime, {
  label: "expo-push:register",
  execute: registerExpoPush,
});

async function register({ environmentId }: ExpoPushConnection, token: string | null) {
  const credentials = await runtime.runPromise(
    registerPush.run(appAtomRegistry, { environmentId, input: token }),
  );
  return { environmentId, ...credentials };
}

type ExpoPushState = {
  readonly enabled: boolean | null;
  readonly savedConnectionsById: Parameters<ReturnType<typeof createExpoPushRegistration>>[0];
};

/** Registers the device's push token with every saved connection whenever asked, one pass at a time. */
function startExpoPushSync(readLatest: () => ExpoPushState) {
  let disposed = false;
  let running = false;
  let again = false;
  const synchronize = createExpoPushRegistration(
    register,
    {
      read: () => SecureStore.getItemAsync("t3code.expo-push.registrations"),
      write: (value) => SecureStore.setItemAsync("t3code.expo-push.registrations", value),
    },
    (connection) => runtime.runPromise(clearExpoPush(connection)),
  );
  const synchronizeOnce = async (current: ExpoPushState & { readonly enabled: boolean }) => {
    publishStatus({ pending: true, registered: 0, failed: 0 });
    let token: string | null = null;
    try {
      if (current.enabled) {
        const projectId = expoPushProjectId();
        if (!projectId) throw new Error("This build has no GMACKO Expo project.");
        if (Platform.OS === "android")
          await Notifications.setNotificationChannelAsync("default", {
            name: "Agent notifications",
            importance: Notifications.AndroidImportance.DEFAULT,
          });
        const permission = await Notifications.getPermissionsAsync();
        if (permission.granted) {
          const devicePushToken = await deviceTokens.read(Notifications.getDevicePushTokenAsync);
          token = (await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken })).data;
        }
      }
      const result = await synchronize(current.savedConnectionsById, token);
      if (!disposed) publishStatus({ pending: false, ...result });
    } catch {
      if (!disposed)
        publishStatus({
          pending: false,
          registered: 0,
          failed: Math.max(1, Object.keys(current.savedConnectionsById).length),
        });
    }
  };
  const drain = async () => {
    try {
      while (again && !disposed) {
        again = false;
        const current = readLatest();
        if (current.enabled === null) continue;
        await synchronizeOnce({ ...current, enabled: current.enabled });
      }
    } finally {
      running = false;
    }
  };
  const refresh = () => {
    again = true;
    if (running) return;
    running = true;
    void drain();
  };
  const deviceTokens = createDevicePushTokenSource(refresh);
  refresh();
  const foreground = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      deviceTokens.invalidate();
      refresh();
    }
  });
  const tokenChange = Notifications.addPushTokenListener(deviceTokens.observe);
  return {
    refresh,
    dispose: () => {
      disposed = true;
      foreground.remove();
      tokenChange.remove();
    },
  };
}

export function ExpoPushCoordinator() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { savedConnectionsById, isLoadingSavedConnection } = useSavedRemoteConnections();
  const enabled =
    !isLoadingSavedConnection && AsyncResult.isSuccess(preferences)
      ? preferences.value.expoPushEnabled === true
      : null;
  const latest = useRef<ExpoPushState>({ enabled, savedConnectionsById });
  const refreshRef = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Apply changed preferences and paired servers to the native push-token registration before the foreground listener can refresh it.
  useLayoutEffect(() => {
    latest.current = { enabled, savedConnectionsById };
    refreshRef.current?.();
  }, [enabled, savedConnectionsById]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the AppState and Expo token listeners for native push registration, disposing both at unmount.
  useEffect(() => {
    if (!usesExpoPush()) return;
    const sync = startExpoPushSync(() => latest.current);
    refreshRef.current = sync.refresh;
    return () => {
      refreshRef.current = null;
      sync.dispose();
    };
  }, []);
  return null;
}
