import { expect, it, vi } from "vite-plus/test";

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  close: vi.fn(() => Promise.resolve()),
  captureException: vi.fn(),
  reactNativeErrorHandlersIntegration: vi.fn(() => ({ name: "ReactNativeErrorHandlers" })),
}));

vi.mock("@sentry/react-native", () => sentry);
vi.mock("expo-application", () => ({
  applicationId: "com.example.app",
  nativeApplicationVersion: "1.2.3",
  nativeBuildVersion: "45",
}));
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: { appVariant: "production", sentry: { dsn: "https://key@o1.ingest.sentry.io/1" } },
    },
  },
}));

async function setup() {
  vi.resetModules();
  vi.clearAllMocks();
  return import("./sentry");
}

it("starts only once crash reports are enabled and stops when they are disabled", async () => {
  const { captureRenderError, setSentryEnabled } = await setup();

  captureRenderError(new Error("before consent"), undefined);
  expect(sentry.init).not.toHaveBeenCalled();
  expect(sentry.captureException).not.toHaveBeenCalled();

  await setSentryEnabled(true);
  expect(sentry.init).toHaveBeenCalledTimes(1);
  expect(sentry.init).toHaveBeenCalledWith(
    expect.objectContaining({
      dsn: "https://key@o1.ingest.sentry.io/1",
      environment: "production",
      release: "com.example.app@1.2.3+45",
      dist: "45",
      sendDefaultPii: false,
      attachScreenshot: false,
      attachViewHierarchy: false,
      enableNetworkBreadcrumbs: false,
    }),
  );
  expect(sentry.init.mock.calls[0]?.[0]).not.toHaveProperty("replaysOnErrorSampleRate");

  await setSentryEnabled(false);
  expect(sentry.close).toHaveBeenCalledTimes(1);
  captureRenderError(new Error("after opt-out"), undefined);
  expect(sentry.captureException).not.toHaveBeenCalled();
});

it("waits for a pending close before starting again", async () => {
  const { setSentryEnabled } = await setup();
  await setSentryEnabled(true);
  let finishClose = () => {};
  sentry.close.mockReturnValueOnce(new Promise<void>((resolve) => (finishClose = resolve)));

  void setSentryEnabled(false);
  const restarted = setSentryEnabled(true);
  expect(sentry.init).toHaveBeenCalledTimes(1);

  finishClose();
  await restarted;
  expect(sentry.init).toHaveBeenCalledTimes(2);
});
