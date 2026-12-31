import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  createExpoPushRegistration,
  createDevicePushTokenSource,
  type ExpoPushConnection,
} from "./expoPushRegistration";

const connection: ExpoPushConnection = {
  environmentId: EnvironmentId.make("env"),
  httpBaseUrl: "http://tailnet:4000",
  bearerToken: "paired-token",
};

const mockRegister = () =>
  vi.fn(async (current: ExpoPushConnection, _token: string | null) => current);

const paired = { ...connection, bearerToken: null, dpopAccessToken: "key-bound" };
const offline = { ...connection, bearerToken: null };

function registrationStore(initial: ExpoPushConnection[] = []) {
  let persisted = JSON.stringify(initial);
  return {
    read: async () => persisted,
    write: async (value: string) => {
      persisted = value;
    },
  };
}

describe("Expo registration reconciliation", () => {
  it("keeps push registered when the foreground connection loses its prepared credential", async () => {
    const register = mockRegister();
    const sync = createExpoPushRegistration(register);
    await sync({ env: connection }, "expo-token");
    await sync({ env: offline }, "expo-token");
    expect(register.mock.calls).toEqual([[connection, "expo-token"]]);
    await sync({}, "expo-token");
    expect(register).toHaveBeenLastCalledWith(connection, null);
  });
  it("uses the replacement credential after re-pairing", async () => {
    const register = mockRegister();
    const sync = createExpoPushRegistration(register);
    await sync({ env: connection }, "expo-token");
    const replacement = { ...connection, bearerToken: "new-token" };
    await sync({ env: replacement }, "expo-token");
    expect(register).toHaveBeenLastCalledWith(replacement, "expo-token");
  });
  it("never replays a stale bearer while waiting for the new key-bound session", async () => {
    const storage = registrationStore([connection]);
    const register = mockRegister();
    const sync = createExpoPushRegistration(register, storage);
    await sync({ env: offline }, "expo-token");
    expect(register).not.toHaveBeenCalled();
    expect(await sync({ env: paired }, "expo-token")).toEqual({ registered: 1, failed: 0 });
    expect(register.mock.calls).toEqual([[paired, "expo-token"]]);
    expect(await storage.read()).not.toContain("paired-token");
    await sync({ env: paired }, null);
    expect(register).toHaveBeenLastCalledWith(paired, null);
  });

  it("keeps an offline opt-out pending across restart until the saved session reconnects", async () => {
    const storage = registrationStore([paired]);
    const register = mockRegister();
    const clear = vi.fn(async () => {});
    const sync = createExpoPushRegistration(register, storage, clear);
    expect(await sync({ env: offline }, null)).toEqual({ registered: 0, failed: 1 });
    expect(register).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();

    const restarted = createExpoPushRegistration(register, storage, clear);
    expect(await restarted({ env: paired }, null)).toEqual({ registered: 0, failed: 0 });
    expect(register).toHaveBeenCalledWith(paired, null);
    expect(await storage.read()).toBe("[]");
  });

  it("keeps the last successful credential for cleanup when re-pairing fails", async () => {
    const storage = registrationStore([connection]);
    const register = mockRegister().mockRejectedValueOnce(new Error("offline"));
    const clear = vi.fn(async () => {});
    const sync = createExpoPushRegistration(register, storage, clear);
    expect(await sync({ env: paired }, "expo-token")).toEqual({ registered: 0, failed: 1 });

    const restarted = createExpoPushRegistration(register, storage, clear);
    await restarted({ env: paired }, null);
    expect(register).toHaveBeenLastCalledWith(paired, null);
    expect(clear).toHaveBeenCalledWith(connection);
    expect(await storage.read()).toBe("[]");
  });

  it("cleans up a forgotten environment with the credential renewed during registration", async () => {
    const storage = registrationStore();
    const renewed = { ...paired, dpopAccessToken: "renewed" };
    const register = mockRegister().mockResolvedValueOnce(renewed);
    const clear = vi.fn(async () => {});
    await createExpoPushRegistration(register, storage, clear)({ env: paired }, "expo-token");
    await createExpoPushRegistration(register, storage, clear)({}, "expo-token");
    expect(clear).toHaveBeenCalledWith(renewed);
  });

  it("isolates registration and cleanup when only one environment is reachable", async () => {
    const other = {
      ...connection,
      environmentId: EnvironmentId.make("other"),
      httpBaseUrl: "https://other.test",
    };
    const register = mockRegister().mockRejectedValueOnce(new Error("offline"));
    const sync = createExpoPushRegistration(register);
    expect(await sync({ env: paired, other }, "expo-token")).toEqual({ registered: 1, failed: 1 });
    expect(register.mock.calls).toEqual([
      [paired, "expo-token"],
      [other, "expo-token"],
    ]);
    register.mockClear();
    expect(await sync({ env: offline, other }, null)).toEqual({ registered: 0, failed: 1 });
    expect(register.mock.calls).toEqual([[other, null]]);
  });

  it("retries disabling notifications after an environment comes back online", async () => {
    const register = mockRegister();
    const sync = createExpoPushRegistration(register);
    await sync({ env: connection }, "expo-token");
    register.mockRejectedValueOnce(new Error("offline"));
    expect(await sync({ env: connection }, null)).toEqual({ registered: 0, failed: 1 });
    expect(await sync({ env: connection }, null)).toEqual({ registered: 0, failed: 0 });
    expect(register).toHaveBeenLastCalledWith(connection, null);
  });
  it("finishes an offline removal after the app restarts", async () => {
    const storage = registrationStore();
    const register = mockRegister();
    const sync = createExpoPushRegistration(register, storage);
    await sync({ env: connection }, "expo-token");
    register.mockRejectedValueOnce(new Error("offline"));
    await sync({}, "expo-token");
    const restarted = createExpoPushRegistration(register, storage);
    expect(await restarted({}, "expo-token")).toEqual({ registered: 0, failed: 0 });
    expect(register).toHaveBeenLastCalledWith(connection, null);
  });

  it("retries an unsuccessful unregister after removing an environment", async () => {
    const register = mockRegister();
    const sync = createExpoPushRegistration(register);
    await sync({ env: connection }, "expo-token");
    register.mockRejectedValueOnce(new Error("offline"));
    expect(await sync({}, "expo-token")).toEqual({ registered: 0, failed: 1 });
    expect(await sync({}, "expo-token")).toEqual({ registered: 0, failed: 0 });
    expect(register).toHaveBeenLastCalledWith(connection, null);
    register.mockClear();
    await sync({}, "expo-token");
    expect(register).not.toHaveBeenCalled();
  });
});

it("ignores iOS lookup echoes but refreshes for a new native push token", async () => {
  const refresh = vi.fn();
  const initial = { type: "ios", data: "initial" } as const;
  const rotated = { type: "ios", data: "rotated" } as const;
  const source = createDevicePushTokenSource(refresh);
  const lookup = vi.fn(async () => {
    source.observe(initial);
    return initial;
  });
  expect(await source.read(lookup)).toEqual(initial);
  source.observe(initial);
  expect(refresh).not.toHaveBeenCalled();
  source.observe(rotated);
  source.observe(rotated);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(await source.read(lookup)).toEqual(rotated);
  expect(lookup).toHaveBeenCalledTimes(1);
  source.invalidate();
  expect(await source.read(lookup)).toEqual(initial);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(1);
});
