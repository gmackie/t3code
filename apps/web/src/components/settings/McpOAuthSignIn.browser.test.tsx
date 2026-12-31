import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type McpOAuthSignInEvent,
  type McpOAuthStatusResult,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { GmackoPortalSettings } from "./GmackoPortalSettings";
import { McpOAuthSignIn } from "./McpOAuthSignIn";

const rpc = vi.hoisted(() => ({
  signIn: vi.fn(),
  signOut: vi.fn(),
  status: vi.fn(),
  portal: Object.assign(vi.fn(), { permissionAtom: vi.fn() }),
  relay: vi.fn(),
  save: vi.fn(),
  openExternal: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: rpc.openExternal } }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironmentHttpBaseUrl: () => "https://t3.example",
  usePrimaryEnvironmentId: () => null,
  usePrimaryEnvironment: () => null,
  useEnvironment: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettingsAvailable: () => true,
  useClientSettings: () => "auto",
}));
vi.mock("./SettingsScopeContext", () => ({ useOptionalSettingsScope: () => null }));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mcpOAuthSignIn: rpc.signIn,
    mcpOAuthSignOut: rpc.signOut,
    mcpOAuthStatus: rpc.status,
    gmackoPortal: rpc.portal,
    gmackoRelease: rpc.portal,
    relayEnrollment: rpc.relay,
    updateSettings: rpc.save,
  },
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: vi.fn() }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));

function setup(prompt: McpOAuthSignInEvent) {
  const signIn = Atom.make(AsyncResult.success<McpOAuthSignInEvent>(prompt));
  let connected = false;
  const status = Atom.make(() =>
    AsyncResult.success<McpOAuthStatusResult>({
      gmacko: { status: connected ? "connected" : "signed-out" },
    }),
  );
  rpc.signIn.mockReset().mockReturnValue(signIn);
  rpc.status.mockReset().mockReturnValue(status);
  rpc.signOut.mockReset().mockImplementation(() => {
    connected = false;
    return Promise.resolve({ _tag: "Success" });
  });
  rpc.portal.mockReset();
  rpc.portal.permissionAtom.mockReset().mockReturnValue(Atom.make(true));
  rpc.relay.mockReset().mockReturnValue(Atom.make(AsyncResult.success(null)));
  rpc.save.mockReset().mockResolvedValue({ _tag: "Success" });
  rpc.openExternal.mockClear();
  return () => {
    connected = true;
    appAtomRegistry.set(signIn, AsyncResult.success<McpOAuthSignInEvent>({ type: "connected" }));
  };
}

it("shows the GitHub code before the user opens the verification page", async () => {
  const prompt = {
    type: "authorize" as const,
    authorizationUrl: "https://github.com/login/device",
    userCode: "ABCD-EFGH",
  };
  setup(prompt);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <McpOAuthSignIn
        environmentId={EnvironmentId.make("device-test")}
        projectId={null}
        server="github"
        canManage
        status={{ status: "signed-out" }}
        onChanged={() => undefined}
      />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Sign in" }).click();
  await expect.element(screen.getByText(prompt.userCode)).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Copy code & open GitHub" }))
    .toHaveAttribute("href", prompt.authorizationUrl);
  expect(rpc.openExternal).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
});

const environmentId = EnvironmentId.make("portal-test");
const authorizationUrl = "https://portal.example/authorize";
const portal = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://portal.example/mcp",
    headers: [],
    auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
  },
} as const;

function settings(config?: McpServerConfig, canEdit = true, portalOnly = false) {
  return (
    <AppAtomRegistryProvider>
      <GmackoPortalSettings
        environmentId={environmentId}
        config={config}
        canManage
        canEdit={canEdit}
        lockedReason={undefined}
        portalOnly={portalOnly}
        portalOnlyLockedReason={undefined}
      />
    </AppAtomRegistryProvider>
  );
}

it("keeps portal administration opt-in and clears orchestration when fleet access is withdrawn", async () => {
  setup({ type: "authorize", authorizationUrl });
  await using screen = await render(settings(undefined, false));
  const add = screen.getByRole("button", { name: "Add portal" });
  await expect.element(add).toBeDisabled();
  await screen.rerender(settings());
  await add.click();
  const dialog = page.getByRole("dialog");
  const url = dialog.getByLabelText("Portal URL");
  const submit = dialog.getByRole("button", { name: "Add portal" });
  await url.fill("https://portal.example/mcp?token=private");
  await expect.element(submit).toBeDisabled();
  await url.fill("https://portal.example/");
  const fleet = dialog.getByRole("checkbox", { name: "View environments" });
  const orchestrate = dialog.getByRole("checkbox", {
    name: "Orchestrate work across environments",
  });
  await expect.element(orchestrate).toHaveAttribute("aria-disabled", "true");
  await fleet.click();
  await orchestrate.click();
  await expect.element(orchestrate).toBeChecked();
  await fleet.click();
  await expect.element(orchestrate).not.toBeChecked();
  await submit.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { mcpServers: { gmacko: portal } } },
  });
});

it("authorizes a portal on the selected environment and keeps sign-out available while disabled", async () => {
  const completeSignIn = setup({ type: "authorize", authorizationUrl });
  await using screen = await render(settings(portal));
  await screen.getByRole("button", { name: "Sign in" }).click();
  await vi.waitFor(() => expect(rpc.openExternal).toHaveBeenCalledWith(authorizationUrl));
  expect(rpc.signIn).toHaveBeenCalledWith({
    environmentId,
    input: { server: "gmacko", callbackOrigin: "https://t3.example" },
  });
  await act(completeSignIn);
  await expect.element(screen.getByText("Signed in")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  await screen.getByRole("switch", { name: "Enable Gmacko Portal MCP" }).click();
  const off = { ...portal, enabled: false };
  await vi.waitFor(() =>
    expect(rpc.save).toHaveBeenCalledWith({
      environmentId,
      input: { patch: { mcpServers: { gmacko: off } } },
    }),
  );
  await screen.rerender(settings(off));
  await screen.getByRole("button", { name: "Sign out" }).click();
  expect(rpc.signOut).toHaveBeenCalledWith({ environmentId, input: { server: "gmacko" } });
  await expect.element(screen.getByRole("button", { name: "Edit" })).toBeVisible();
  await screen.getByRole("button", { name: "Remove" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(rpc.save).toHaveBeenLastCalledWith({
    environmentId,
    input: { patch: { mcpServers: { gmacko: null } } },
  });
});

it("keeps portal-only access reversible after removing the portal without rewriting saved servers", async () => {
  setup({ type: "authorize", authorizationUrl });
  await using screen = await render(settings(portal));
  const toggle = screen.getByRole("switch", { name: "Use only the portal and local T3 tools" });
  await toggle.click();
  expect(rpc.save).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { gmackoPortalOnly: true } },
  });
  await screen.rerender(settings(undefined, false, true));
  await expect.element(toggle).toBeChecked();
  await expect.element(toggle).toHaveAttribute("aria-disabled", "true");
  await screen.rerender(settings(undefined, true, true));
  await toggle.click();
  expect(rpc.save).toHaveBeenLastCalledWith({
    environmentId,
    input: { patch: { gmackoPortalOnly: false } },
  });
});

it("loads portal data on demand and refreshes after an unconfirmed change without repeating it", async () => {
  const signIn = setup({ type: "authorize", authorizationUrl });
  const endpoint = portal.transport.url;
  const status = {
    endpoint,
    connections: [{ id: "issues", label: "Issue tracker", enabled: false, tools: ["lookup"] }],
    environments: [{ id: "mini", label: "Office Mac", enabled: false }],
    grants: [{ id: "client-grant", clientId: "desktop", revoked: false }],
    activity: [],
    gatekeeper: { connected: true },
    canManageConnections: true,
    canManageEnvironments: false,
    canRevoke: true,
  };
  rpc.portal.mockResolvedValue({ _tag: "Success", value: status });
  signIn();
  await using screen = await render(settings(portal));
  const manage = screen.getByRole("button", { name: "Manage portal" });
  await expect.element(manage).toBeVisible();
  expect(rpc.portal).not.toHaveBeenCalled();
  await manage.click();
  const dialog = page.getByRole("dialog");
  const toggle = dialog.getByRole("switch", { name: "Issue tracker" });
  await expect.element(toggle).not.toBeChecked();
  expect(rpc.portal).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { endpoint, action: "status" },
  });
  await toggle.click();
  const confirm = page.getByRole("alertdialog");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect(rpc.portal).toHaveBeenCalledTimes(1);
  await toggle.click();
  rpc.portal.mockResolvedValueOnce({ _tag: "Failure" });
  await confirm.getByRole("button", { name: "Enable" }).click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(rpc.portal).toHaveBeenLastCalledWith({
    environmentId,
    input: { endpoint, action: "connection", id: "issues", enabled: true },
  });
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect.element(toggle).not.toBeChecked();
  expect(rpc.portal).toHaveBeenCalledTimes(3);
  expect(rpc.portal).toHaveBeenLastCalledWith({
    environmentId,
    input: { endpoint, action: "status" },
  });
  await dialog.getByRole("button", { name: "Environments" }).click();
  await expect.element(dialog.getByText("Office Mac")).toBeVisible();
  await expect.element(dialog.getByRole("switch")).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: "Access" }).click();
  await dialog.getByRole("button", { name: "Revoke" }).click();
  rpc.portal.mockResolvedValueOnce({
    _tag: "Success",
    value: { ...status, grants: [{ ...status.grants[0], revoked: true }] },
  });
  await confirm.getByRole("button", { name: "Revoke" }).click();
  await expect.element(dialog.getByText("Revoked")).toBeVisible();
  expect(rpc.portal).toHaveBeenLastCalledWith({
    environmentId,
    input: { endpoint, action: "revoke", id: "client-grant" },
  });
});

it("keeps the portal manager closed without permission on the selected environment", async () => {
  const signIn = setup({ type: "authorize", authorizationUrl });
  rpc.portal.permissionAtom.mockReturnValue(Atom.make(false));
  signIn();
  await using screen = await render(settings(portal));
  await expect.element(screen.getByText("Signed in")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Manage portal" }))
    .not.toBeInTheDocument();
  expect(rpc.portal).not.toHaveBeenCalled();
});

it("allows closing a slow portal read without showing stale results after reopening", async () => {
  const signIn = setup({ type: "authorize", authorizationUrl });
  const first = Promise.withResolvers<unknown>();
  rpc.portal.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ _tag: "Failure" });
  signIn();
  await using screen = await render(settings(portal));
  const manage = screen.getByRole("button", { name: "Manage portal" });
  await manage.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await manage.click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  await act(() =>
    first.resolve({
      _tag: "Success",
      value: {
        endpoint: portal.transport.url,
        connections: [],
        grants: [],
        environments: [],
        activity: [],
      },
    }),
  );
  await expect.element(dialog.getByRole("alert")).toBeVisible();
});
