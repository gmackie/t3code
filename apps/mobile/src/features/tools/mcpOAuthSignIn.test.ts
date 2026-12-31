import { type McpOAuthSignInEvent } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  signIn: vi.fn(),
  openBrowser: vi.fn(),
  confirm: vi.fn(),
  dismissBrowser: vi.fn(),
  platform: "android",
  appStateListener: null as null | ((state: string) => void),
  removeAppStateListener: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platform;
    },
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListener = listener;
      return { remove: mocks.removeAppStateListener };
    },
  },
}));
vi.mock("../../components/ui/Dialog", () => ({ confirm: mocks.confirm }));
vi.mock("expo-web-browser", () => ({
  WebBrowserResultType: { OPENED: "opened" },
  openBrowserAsync: mocks.openBrowser,
  dismissBrowser: mocks.dismissBrowser,
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { subscribe: mocks.subscribe } }));
vi.mock("../../state/server", () => ({ serverEnvironment: { mcpOAuthSignIn: mocks.signIn } }));
vi.mock("../../state/session", () => ({ usePreparedConnection: () => null }));

import { signInToMcpServer } from "./mcpOAuthSignIn";

const input = {
  environmentId: EnvironmentId.make("remote"),
  httpBaseUrl: "https://t3.example/path",
  server: "forgegraph",
  projectId: ProjectId.make("project"),
  messages: mSource,
};
let emit: (result: AsyncResult.AsyncResult<McpOAuthSignInEvent, unknown>) => void;
const authorize = () =>
  emit(
    AsyncResult.success({ type: "authorize", authorizationUrl: "https://forge.example/authorize" }),
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.platform = "android";
  mocks.appStateListener = null;
  mocks.signIn.mockReturnValue({});
  mocks.subscribe.mockImplementation((_atom, listener) => {
    emit = listener;
    return mocks.unsubscribe;
  });
  mocks.dismissBrowser.mockResolvedValue({ type: "dismiss" });
});

afterEach(() => vi.useRealTimers());

describe("signInToMcpServer", () => {
  it("shows the device user code before opening the provider and waits after the browser closes", async () => {
    mocks.openBrowser.mockResolvedValue({ type: "dismiss" });
    const result = signInToMcpServer(input);
    emit(
      AsyncResult.success({
        type: "authorize",
        authorizationUrl: "https://github.com/login/device",
        userCode: "ABCD-EFGH",
      }),
    );
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "ABCD-EFGH" }));
    expect(mocks.openBrowser).not.toHaveBeenCalled();
    mocks.confirm.mock.calls[0]![0].onConfirm();
    expect(mocks.openBrowser).toHaveBeenCalledWith("https://github.com/login/device");
    await vi.runAllTimersAsync();
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    emit(AsyncResult.success({ type: "connected" }));
    await expect(result).resolves.toEqual({ status: "connected" });
  });

  it("keeps Android's browser-open receipt subscribed until the server completes sign-in", async () => {
    mocks.openBrowser.mockResolvedValue({ type: "opened" });
    const result = signInToMcpServer(input);
    authorize();
    await vi.runAllTimersAsync();
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    emit(AsyncResult.success({ type: "connected" }));
    await expect(result).resolves.toEqual({ status: "connected" });
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(mocks.signIn).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { server: "forgegraph", projectId: "project", callbackOrigin: "https://t3.example" },
    });
  });

  it("allows a dismissed iOS sign-in to be retried", async () => {
    mocks.platform = "ios";
    mocks.openBrowser.mockResolvedValueOnce({ type: "cancel" });
    const cancelled = signInToMcpServer(input);
    authorize();
    await vi.runAllTimersAsync();
    await expect(cancelled).resolves.toEqual({ status: "cancelled" });

    mocks.openBrowser.mockResolvedValueOnce({ type: "opened" });
    const retry = signInToMcpServer(input);
    authorize();
    emit(AsyncResult.success({ type: "connected" }));
    await expect(retry).resolves.toEqual({ status: "connected" });
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("cancels when Android returns from a closed browser without completing sign-in", async () => {
    mocks.openBrowser.mockResolvedValue({ type: "opened" });
    const result = signInToMcpServer(input);
    authorize();
    mocks.appStateListener?.("background");
    mocks.appStateListener?.("active");
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ status: "cancelled" });
    expect(mocks.removeAppStateListener).toHaveBeenCalledOnce();
  });

  it("lets the server's completion receipt win when it arrives just after the browser closes", async () => {
    mocks.openBrowser.mockResolvedValue({ type: "opened" });
    const result = signInToMcpServer(input);
    authorize();
    mocks.appStateListener?.("background");
    mocks.appStateListener?.("active");
    emit(AsyncResult.success({ type: "connected" }));
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ status: "connected" });
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  });

  it("reports a browser launch failure instead of leaving sign-in pending", async () => {
    mocks.openBrowser.mockRejectedValue(new Error("No browser available"));
    const result = signInToMcpServer(input);
    authorize();
    await expect(result).resolves.toEqual({ status: "failed", message: "No browser available" });
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  });

  it("ends an abandoned Android sign-in and ignores a late connected event", async () => {
    mocks.openBrowser.mockResolvedValue({ type: "opened" });
    const controller = new AbortController();
    const result = signInToMcpServer({ ...input, signal: controller.signal });
    authorize();
    controller.abort();
    await expect(result).resolves.toEqual({ status: "cancelled" });
    emit(AsyncResult.success({ type: "connected" }));
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  });

  it("reports server failures and releases its subscription", async () => {
    const result = signInToMcpServer(input);
    emit(AsyncResult.failure(Cause.fail(new Error("The grant was rejected"))));
    await expect(result).resolves.toEqual({ status: "failed", message: "The grant was rejected" });
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  });
});
