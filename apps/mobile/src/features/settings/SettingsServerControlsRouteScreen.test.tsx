import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactNode, act } from "react";

import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import type { TextInputDialogRequest } from "../../components/ui/Dialog.types";
import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: vi.fn(),
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    projectSelected: false,
    readOnly: new Set<string>(),
    signedIn: true,
    navigate: vi.fn(),
    linked: [] as { environmentId: string; label: string }[],
    canUpdate: true,
    prompt: vi.fn<(request: TextInputDialogRequest) => void>(),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("../cloud/cloudAuth", () => ({
  cloudAuthMode: "oidc",
  useCloudAuth: () => ({ isLoaded: true, isSignedIn: mocks.signedIn, userId: "owner" }),
}));
vi.mock("../cloud/managedRelayState", () => ({
  useManagedRelayEnvironments: () => ({ accountId: "owner", data: mocks.linked }),
}));
vi.mock("./GmackoPortalAccount", () => ({ GmackoPortalAccount: () => null }));
vi.mock("./GmackoPortalSection", () => ({ GmackoPortalSection: () => null }));
vi.mock("./GmackoRelease", () => ({ OfflineRelease: () => null }));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert, prompt: mocks.prompt }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    typeof atom === "boolean" ? atom : AsyncResult.success({ labsWarningAccepted: true }),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
vi.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
vi.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
vi.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: (environmentId: string) => !mocks.readOnly.has(environmentId),
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: { permissionAtom: () => mocks.canUpdate },
    settingsValueAtom: () => null,
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: mocks.targets,
    presentationById: new Map(mocks.targets.map((target) => [target.environmentId, target])),
  }),
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "directory" }),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: (props: {
    accessibilityLabel: string;
    secureTextEntry?: boolean;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      type={props.secureTextEntry ? "password" : "text"}
      value={props.value}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("../layout/account-presentation", () => ({ openAccount: vi.fn() }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ menus, children }: { menus?: readonly AppBarMenu[]; children: ReactNode }) => (
    <>
      <nav>
        {menus?.map((menu) =>
          menu.items.map((group) =>
            "items" in group
              ? group.items.map((item) =>
                  "onPress" in item ? (
                    <button key={item.id} onClick={item.onPress}>
                      {item.title}
                    </button>
                  ) : null,
                )
              : null,
          ),
        )}
      </nav>
      {children}
    </>
  ),
}));
vi.mock("../../components/ui/ListActionRow", async () => ({
  ListActionRow: (await import("../../components/ui/Button")).Button,
}));
vi.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
vi.mock("./components/SettingSwitch", () => ({ SettingSwitch: () => null }));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: { label: string; state: { disabled: boolean } }) => (
    <button role="switch" disabled={props.state.disabled}>
      {props.label}
    </button>
  ),
}));
vi.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
vi.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
vi.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
vi.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./settings-environment-filter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./settings-environment-filter")>();
  return {
    ...actual,
    useSettingsEnvironmentFilter: () => ({
      ...actual.useSettingsEnvironmentFilter(),
      projectGroups: [
        {
          key: "project",
          label: "Project",
          members: mocks.targets.flatMap(({ environmentId }) =>
            ["project", "second-checkout"].map((id) => ({
              project: { environmentId, id, workspaceRoot: `/work/${id}` },
            })),
          ),
        },
      ],
      selectedProjectKey: mocks.projectSelected ? "project" : null,
    }),
  };
});

vi.mock("./components/ForgeGraphSignInSection", () => ({ ForgeGraphSignInSection: () => null }));

import { ClefRankingSection } from "./ClefRankingSection";
import { SettingsGmackoPortalRouteScreen } from "./SettingsGmackoPortalRouteScreen";
import { SettingsEnvironmentFilterProvider } from "./settings-environment-filter";
import { SettingsLabsRouteScreen } from "./ThreadSettingsSections";
import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string, managedPolicy?: ManagedPolicySummary) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      managedPolicy,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        platform: { machine: "desktop" },
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          clefCredentials: true,
          threadGroups: true,
          fastWorktreeCheckout: true,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.signedIn = true;
  mocks.linked = [];
  mocks.navigate.mockReset();
  mocks.canUpdate = true;
  mocks.prompt.mockReset();
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

function render(screen: ReactNode) {
  act(() =>
    root.render(
      <SettingsEnvironmentFilterProvider open>{screen}</SettingsEnvironmentFilterProvider>,
    ),
  );
}

function buttons(label: string, parent: ParentNode = container) {
  return [...parent.querySelectorAll("button")].filter((button) => button.textContent === label);
}

function machineSwitch(feature: string, machine: string) {
  return buttons(machine, container.querySelector(`section[aria-label="Beta: ${feature}"]`)!)[0]!;
}

describe("SettingsGmackoPortalRouteScreen", () => {
  it("offers linked machines until they are saved or the account signs out", () => {
    mocks.linked = [
      { environmentId: "local", label: "Cloud alias" },
      { environmentId: "remote", label: "Remote" },
    ];
    render(<SettingsGmackoPortalRouteScreen />);
    expect(buttons("Local")).toHaveLength(1);
    expect(buttons("Cloud alias")).toHaveLength(0);
    act(() => buttons("Remote")[0]!.click());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("SettingsEnvironments");

    mocks.signedIn = false;
    render(<SettingsGmackoPortalRouteScreen />);
    expect(buttons("Remote")).toHaveLength(0);
    expect(buttons("Local")).toHaveLength(1);
  });
});

describe("SettingsLabsRouteScreen", () => {
  it("filters all server options together and leaves device settings available", () => {
    mocks.targets = [environment("local", "Local"), environment("remote", "Remote")];
    render(<SettingsLabsRouteScreen />);
    const select = (label: string) =>
      act(() => buttons(label, container.querySelector("nav")!)[0]!.click());

    select("Local");
    expect(
      buttons("Local").filter((button) => button.getAttribute("role") === "switch"),
    ).toHaveLength(0);
    expect(buttons("Set up Workers AI")).toHaveLength(1);
    expect(machineSwitch("Workflows", "Remote").disabled).toBe(false);

    select("Remote");
    expect(buttons("Set up Workers AI")).toHaveLength(0);
    expect(container.textContent).toContain("Connect an environment or select one in the filter");
    expect(buttons("One question at a time")[0]!.disabled).toBe(false);

    select("All connected environments");
    expect(buttons("Set up Workers AI")).toHaveLength(2);
    expect(machineSwitch("Workflows", "Local").disabled).toBe(false);
  });

  it.each([
    ["Guest links", { guestSharingEnabled: true }],
    ["Workflows", { workflowsEnabled: true }],
    ["MCP gateway", { mcpGatewayEnabled: true }],
    ["Simlock device hosts", { simlockDeviceHostsEnabled: true }],
    ["Keep agents on the Simlock pool", { agentDevicesAvoidLocal: false }],
  ] as const)("updates %s only on the chosen server", (label, patch) => {
    mocks.targets = [environment("local", "Local"), environment("remote", "Remote")];
    render(<SettingsLabsRouteScreen />);
    act(() => machineSwitch(label, "Remote").click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch },
    });
  });

  it("allows signed-out users to turn off existing guest links and requires sign-in to enable them", () => {
    mocks.signedIn = false;
    const remote = environment("remote", "Remote");
    remote.serverConfig.settings.guestSharingEnabled = true;
    mocks.targets = [environment("local", "Local"), remote];
    render(<SettingsLabsRouteScreen />);
    expect(buttons("Sign in")).toHaveLength(1);
    expect(machineSwitch("Guest links", "Local").disabled).toBe(true);
    act(() => machineSwitch("Guest links", "Remote").click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { guestSharingEnabled: false } },
    });
  });

  it("respects per-setting policy and read-only access without blocking other machines", () => {
    mocks.readOnly.add("local");
    const remote = environment("remote", "Remote", {
      organization: "Acme",
      lockedSettings: ["mcpGatewayEnabled", "workflowSkippedRunsKept"],
      limits: { connect: false },
    });
    remote.serverConfig.settings.workflowsEnabled = true;
    mocks.targets = [environment("local", "Local"), remote];
    render(<SettingsLabsRouteScreen />);
    expect(machineSwitch("Workflows", "Local").disabled).toBe(true);
    expect(machineSwitch("Workflows", "Remote").disabled).toBe(false);
    expect(machineSwitch("Guest links", "Remote").disabled).toBe(true);
    expect(machineSwitch("MCP gateway", "Remote").disabled).toBe(true);
    expect(buttons("Skipped runs kept")[0]!.disabled).toBe(true);
  });

  it("disables switches, retention and reset when the settings command is unavailable", () => {
    mocks.canUpdate = false;
    const settings = mocks.targets[0]!.serverConfig.settings;
    settings.workflowsEnabled = true;
    settings.workflowSkippedRunsKept = 12;
    render(<SettingsLabsRouteScreen />);
    expect(machineSwitch("Workflows", "Local").disabled).toBe(true);
    expect(buttons("Skipped runs kept")[0]!.disabled).toBe(true);
    expect(buttons("Reset skipped runs kept")[0]!.disabled).toBe(true);
  });

  it("validates and resets skipped-run retention on the workflow-enabled machine", () => {
    const remote = environment("remote", "Remote");
    remote.serverConfig.settings.workflowsEnabled = true;
    remote.serverConfig.settings.workflowSkippedRunsKept = 42;
    mocks.targets = [environment("local", "Local"), remote];
    render(<SettingsLabsRouteScreen />);
    expect(buttons("Skipped runs kept")).toHaveLength(1);
    const submit = (value: string) => {
      act(() => buttons("Skipped runs kept")[0]!.click());
      const request = mocks.prompt.mock.lastCall![0];
      expect(request.initialValue).toBe("42");
      act(() => request.onConfirm(value));
    };
    for (const value of ["", "-1", "1.5", "10001"]) submit(value);
    expect(mocks.alert).toHaveBeenCalledTimes(4);
    submit("42");
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    submit("0");
    submit("10000");
    act(() => buttons("Reset skipped runs kept")[0]!.click());
    expect(mocks.updateSettings.mock.calls).toEqual(
      [0, 10000, 500].map((workflowSkippedRunsKept) => [
        { environmentId: "remote", input: { patch: { workflowSkippedRunsKept } } },
      ]),
    );
  });

  it("keeps a Workers AI token with its server across selection changes and drops the draft after saving", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    mocks.targets = [local, remote];
    render(<ClefRankingSection />);
    const enter = (field: string, value: string) => {
      const input = container.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)!;
      act(() => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    act(() => buttons("Set up Workers AI")[1]!.click());
    const accountId = "a".repeat(32);
    enter("Cloudflare account ID", accountId);
    enter("Cloudflare API token", "remote-token");
    mocks.targets = [remote, local];
    render(<ClefRankingSection />);
    await act(async () => buttons("Save")[0]!.click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { clefCredentials: { accountId, apiToken: "remote-token" } } },
    });
    const configured = environment("remote", "Remote");
    configured.serverConfig.settings.clefCredentials = { accountId, apiToken: "••••••" };
    mocks.targets = [configured, local];
    render(<ClefRankingSection />);
    expect(buttons("Rank suggestions with Clef 2").map((button) => button.disabled)).toEqual([
      false,
      true,
    ]);
    act(() => buttons("Manage Workers AI")[0]!.click());
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  });
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends text saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    render(<SettingsWorktreesRouteScreen />);

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    render(<SettingsWorktreesRouteScreen />);
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    render(<SettingsThreadsRouteScreen />);

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    render(<SettingsThreadsRouteScreen />);

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    render(<SettingsThreadsRouteScreen />);
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });
});
