import type { DevicePushToken } from "expo-notifications";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import type { SavedRemoteConnection } from "../../lib/connection";

export type ExpoPushConnection = Pick<
  SavedRemoteConnection,
  "environmentId" | "httpBaseUrl" | "bearerToken" | "dpopAccessToken"
>;

const Registrations = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      httpBaseUrl: Schema.String,
      bearerToken: Schema.NullOr(Schema.String),
      dpopAccessToken: Schema.optionalKey(Schema.String),
    }),
  ),
);
const decodeRegistrations = Schema.decodeSync(Registrations);
const encodeRegistrations = Schema.encodeSync(Registrations);

// iOS emits the result of a native lookup on the rotation listener as well.
export function createDevicePushTokenSource(refresh: () => void) {
  let current: DevicePushToken | undefined;
  let reading = false;
  return {
    async read(lookup: () => Promise<DevicePushToken>) {
      if (current) return current;
      reading = true;
      try {
        const result = await lookup();
        current ??= result;
        return current;
      } finally {
        reading = false;
      }
    },
    observe(token: DevicePushToken) {
      if (token.type === current?.type && token.data === current.data) return;
      current = token;
      if (!reading) refresh();
    },
    invalidate() {
      current = undefined;
    },
  };
}

/** Only a live connection can register. The last registration survives disconnects for cleanup. */
export function createExpoPushRegistration(
  register: (connection: ExpoPushConnection, token: string | null) => Promise<ExpoPushConnection>,
  storage?: {
    readonly read: () => Promise<string | null>;
    readonly write: (value: string) => Promise<void>;
  },
  unregister: (connection: ExpoPushConnection) => Promise<void> = async (connection) => {
    await register(connection, null);
  },
) {
  let previous: readonly ExpoPushConnection[] | undefined;
  return async (saved: Readonly<Record<string, ExpoPushConnection>>, token: string | null) => {
    if (previous === undefined) {
      const savedState = await storage?.read();
      previous = savedState ? decodeRegistrations(savedState) : [];
    }
    const known = new Map(previous.map((connection) => [connection.environmentId, connection]));
    const connections = Object.values(saved).filter(
      (connection) =>
        (connection.bearerToken || connection.dpopAccessToken) &&
        (token !== null || known.has(connection.environmentId)),
    );
    const removed = previous.filter(({ environmentId }) => !(environmentId in saved));
    // Record new registrations before sending, but keep the last successful
    // credential until a replacement succeeds. Offline entries survive restarts.
    for (const connection of connections) {
      if (!known.has(connection.environmentId)) known.set(connection.environmentId, connection);
    }
    if (storage) await storage.write(encodeRegistrations([...known.values()]));
    const results = await Promise.allSettled(
      connections.map(async (connection) => {
        const current = await register(connection, token);
        if (token !== null) {
          known.set(connection.environmentId, current);
          return;
        }
        // Opt-out is session-scoped. A re-pair may have left the old session registered.
        const old = known.get(connection.environmentId);
        if (
          old &&
          (old.bearerToken !== current.bearerToken ||
            old.dpopAccessToken !== current.dpopAccessToken)
        ) {
          await unregister(old);
        }
        known.delete(connection.environmentId);
      }),
    );
    const removals = await Promise.allSettled(
      removed.map(async (old) => {
        await unregister(old);
        known.delete(old.environmentId);
      }),
    );
    previous = [...known.values()];
    if (storage) await storage.write(encodeRegistrations(previous));
    return {
      registered:
        token === null ? 0 : results.filter((result) => result.status === "fulfilled").length,
      failed:
        token === null
          ? previous.length
          : [...results, ...removals].filter((result) => result.status === "rejected").length,
    };
  };
}
