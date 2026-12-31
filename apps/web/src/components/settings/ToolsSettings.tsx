import { plural, part, msg, useGT, useMessages } from "gt-react";

import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  requiredScopesForServerSettingsPatch,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  mcpServerTransportSummary,
  type McpServerProjectOverride,
  type McpServerTransport,
} from "@t3tools/contracts/agentTools";
import { type ServerProvider } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";
import {
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { McpOAuthSignIn } from "./McpOAuthSignIn";
import { ScopedMcpServerDialog } from "./ScopedMcpServerDialog";
import { ToolsSettingsPanel } from "./ToolsSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  collectSkillRows,
  filterSkillRows,
  groupSkillRows,
  isSkillDisabled,
  listMcpServerRows,
  mcpServerForTarget,
  withoutProjectServerSwitch,
  type McpServerRow,
  SKILL_GROUP_LABELS,
  skillReachesSomeProviders,
  type SkillRow,
  type ToolsTab,
  withSkillDisabled,
} from "./scopedTools.logic";
import { useScopedSettings, useScopedSettingsWriteAllowed } from "./useScopedSettings";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

interface ToolsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
  readonly supportsAgentTools: boolean;
}

function useToolsTargets(): ReadonlyArray<ToolsTarget> {
  const { scope, connectedEnvironments } = useSettingsScope();
  const connected = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = connected.get(member.environmentId);
      return environment
        ? [
            {
              environmentId: member.environmentId,
              label: environment.label,
              projectId: member.id,
              cwd: member.workspaceRoot,
              supportsAgentTools:
                environment.serverConfig?.environment.capabilities.agentTools === true,
            },
          ]
        : [];
    });
  }
  return connectedEnvironments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId: null,
    cwd: null,
    supportsAgentTools: environment.serverConfig?.environment.capabilities.agentTools === true,
  }));
}

type ToolsSettingsSnapshot = NonNullable<
  ReturnType<typeof useSettingsScope>["connectedEnvironments"][number]["serverConfig"]
>["settings"];

function usePersistToolsPatch() {
  const m = useMessages();
  const targets = useToolsTargets();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "update tools",
  });
  const queues = useRef(new Map<EnvironmentId, Promise<boolean>>());
  const written = useRef(
    new Map<
      string,
      { readonly base: ToolsSettingsSnapshot; readonly next: ToolsSettingsSnapshot }
    >(),
  );
  return (
    apply: (input: {
      readonly settings: ToolsSettingsSnapshot;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId | null;
    }) => ServerSettingsPatch | null,
    onSaved?: (target: ToolsTarget) => void,
    writeTargets: ReadonlyArray<ToolsTarget> = targets,
  ) => {
    const saves = writeTargets.map((target) => {
      const save = async () => {
        const config = appAtomRegistry.get(serverEnvironment.configValueAtom(target.environmentId));
        if (!config?.environment.capabilities.agentTools) {
          toastManager.add({
            type: "warning",
            title: m(msg("Tools not saved")),
            description: m(
              msg`Update ${{ value0: target.label }} to manage skills and MCP servers.`,
            ),
          });
          return false;
        }
        const pushed = config.settings;
        const pending = written.current.get(target.environmentId);
        const settings = pending?.base === pushed ? pending.next : pushed;
        let patch: ServerSettingsPatch | null;
        try {
          patch = apply({
            settings,
            environmentId: target.environmentId,
            projectId: target.projectId,
          });
        } catch (error) {
          toastManager.add({
            type: "warning",
            title: m(msg("Tools not saved")),
            description: error instanceof Error ? error.message : m(msg("Could not update tools.")),
          });
          return false;
        }
        if (patch === null) return true;
        const missing = requiredScopesForServerSettingsPatch(patch, settings).find(
          (scope) => !readEnvironmentScope(target.environmentId, scope),
        );
        if (missing) {
          toastManager.add({
            type: "warning",
            title: m(msg("Tools not saved")),
            description: m(
              msg`This connection lacks permission to change tools on ${{ value0: target.label }}.`,
            ),
          });
          return false;
        }
        const result = await updateSettings({
          environmentId: target.environmentId,
          input: { patch },
        });
        if (result._tag === "Failure") {
          written.current.delete(target.environmentId);
          toastManager.add({
            type: "warning",
            title: m(msg("Tools not saved")),
            description: m(msg`Could not save tools on ${{ value0: target.label }}. Try again.`),
          });
          return false;
        }
        written.current.set(target.environmentId, {
          base: pushed,
          next: result.value,
        });
        onSaved?.(target);
        return true;
      };
      const next = (queues.current.get(target.environmentId) ?? Promise.resolve(true))
        .then(save)
        .catch((error: unknown) => {
          written.current.delete(target.environmentId);
          toastManager.add({
            type: "warning",
            title: m(msg("Tools not saved")),
            description: error instanceof Error ? error.message : m(msg("Could not update tools.")),
          });
          return false;
        });
      queues.current.set(target.environmentId, next);
      void next.then(() => {
        if (queues.current.get(target.environmentId) === next)
          queues.current.delete(target.environmentId);
      });
      return next;
    });
    return Promise.all(saves).then((results) => results.length > 0 && results.every(Boolean));
  };
}

function projectOverridePatch<K extends "mcpServers" | "disabledSkills">(
  settings: {
    readonly projectSettingsOverrides: Readonly<Record<string, Record<string, unknown>>>;
  },
  projectId: ProjectId,
  key: K,
  value: Readonly<Record<string, unknown>>,
): ServerSettingsPatch {
  return {
    projectSettingsOverrides: {
      [projectId]: { ...settings.projectSettingsOverrides[projectId], [key]: value },
    },
  } as ServerSettingsPatch;
}

export function ToolsSettings({
  tab = "skills",
  onTabChange,
}: {
  readonly tab?: ToolsTab;
  readonly onTabChange: (tab: ToolsTab) => void;
}) {
  const m = useMessages();
  const selectTab = onTabChange;
  const persist = usePersistToolsPatch();
  const { search, scope } = useSettingsScope();
  const unsupported = useToolsTargets().filter((target) => !target.supportsAgentTools);
  return (
    <SettingsPageContainer>
      <div className="px-3 sm:px-4">
        <ToggleGroup
          aria-label={m(msg("Tools"))}
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "skills" || value === "mcp") selectTab(value);
          }}
        >
          <Toggle value="skills">{m(msg("Skills"))}</Toggle>
          <Toggle value="mcp">{m(msg("MCP servers"))}</Toggle>
        </ToggleGroup>
      </div>
      {unsupported.length > 0 ? (
        <SettingsSection title={m(msg("Update environment"))}>
          <SettingsRow
            title={m(msg("Tools settings need a newer server"))}
            description={m(
              msg`Update ${{ value0: [...new Set(unsupported.map((target) => target.label))].join(", ") }} to manage skills and MCP servers for this scope.`,
            )}
          />
        </SettingsSection>
      ) : tab === "mcp" ? (
        scope.kind === "environment" ? (
          <>
            <ToolsSettingsPanel />
            <McpServersPanel persist={persist} pluginsOnly />
          </>
        ) : (
          <McpServersPanel
            key={JSON.stringify([search.project, search.machine, search.checkout])}
            persist={persist}
          />
        )
      ) : (
        <SkillsPanel persist={persist} />
      )}
    </SettingsPageContainer>
  );
}

function SkillsPanel({ persist }: { readonly persist: ReturnType<typeof usePersistToolsPatch> }) {
  const m = useMessages();
  const { scope, target } = useSettingsScope();
  const environmentId = target?.environmentId ?? null;
  const searchableSetting = useSearchableSetting();
  const targets = useToolsTargets();
  const cwd = targets.find((candidate) => candidate.environmentId === environmentId)?.cwd ?? null;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId ?? ("" as EnvironmentId))) ??
    EMPTY_PROVIDERS;
  const disabledSkills = useScopedSettings((settings) => settings.disabledSkills);
  const canWrite = useScopedSettingsWriteAllowed();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const enabledProviders = providers.filter((provider) => provider.enabled);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";

  const refresh = async (fresh: boolean) => {
    if (environmentId === null) return;
    setRefreshing(true);
    await Promise.all(
      enabledProviders.map((provider) =>
        refreshProviders({
          environmentId,
          input: {
            instanceId: provider.instanceId,
            ...(cwd === null ? {} : { cwd }),
            ...(fresh ? { fresh: true } : {}),
          },
        }),
      ),
    );
    setRefreshing(false);
  };

  // Keyed on checkout and providers, not status pushes, so a scan's own result can't retrigger it.
  const scanKey = `${environmentId}:${cwd}:${enabledProviders.map((provider) => provider.instanceId).join(",")}`;
  const scannedKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks each provider to rescan the shown checkout's skills, which they only do on request
  useEffect(() => {
    if (cwd === null || scannedKeyRef.current === scanKey) return;
    scannedKeyRef.current = scanKey;
    void refresh(false);
  }, [cwd, refresh, scanKey]);

  const rows = collectSkillRows(providers, cwd);
  const groups = groupSkillRows(filterSkillRows(rows, query));

  const setSkillDisabled = (name: string, disabled: boolean) =>
    persist(({ settings, projectId }) => {
      if (projectId === null) {
        return { disabledSkills: [...withSkillDisabled(settings.disabledSkills, name, disabled)] };
      }
      const switches = { ...settings.projectSettingsOverrides[projectId]?.disabledSkills };
      const inheritedOff = isSkillDisabled(settings.disabledSkills, name);
      for (const key of Object.keys(switches)) {
        if (key.toLowerCase() === name.toLowerCase()) delete switches[key];
      }
      // A switch that matches the environment is not an override.
      if (disabled !== inheritedOff) switches[name] = disabled;
      return projectOverridePatch(settings, projectId, "disabledSkills", switches);
    });

  return (
    <>
      <SettingsSection
        {...searchableSetting("tools-skills")}
        hideTitle
        variant="plain"
        className="px-3 sm:px-4"
      >
        <div className="flex items-center gap-2">
          <InputGroup className="min-w-0 flex-1">
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              placeholder={m(msg("Filter skills"))}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label={m(msg("Filter skills"))}
            />
          </InputGroup>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={m(msg("Rescan skills"))}
                  disabled={refreshing || environmentId === null}
                  onClick={() => void refresh(true)}
                />
              }
            >
              <RefreshCwIcon className={refreshing ? "size-3.5 animate-spin" : "size-3.5"} />
            </TooltipTrigger>
            <TooltipPopup side="top">{m(msg("Rescan skill folders"))}</TooltipPopup>
          </Tooltip>
        </div>
      </SettingsSection>
      {rows.length === 0 ? (
        <SettingsSection title={m(msg("Skills"))}>
          <SettingsRow
            title={refreshing ? m(msg("Looking for skills…")) : m(msg("No skills found"))}
            description={
              refreshing
                ? undefined
                : m(
                    msg(
                      "Agents load skills from folders like ~/.agents/skills and .claude/skills. Add one there and rescan.",
                    ),
                  )
            }
          />
        </SettingsSection>
      ) : groups.length === 0 ? (
        <SettingsSection title={m(msg("Skills"))}>
          <SettingsRow title={m(msg`No skills match “${{ value0: query.trim() }}”`)} />
        </SettingsSection>
      ) : (
        groups.map(({ group, rows: groupRows }) => (
          <SettingsSection key={group} title={SKILL_GROUP_LABELS[group]}>
            {groupRows.map((row) => (
              <SkillSettingsRow
                key={row.name}
                row={row}
                disabled={isSkillDisabled(disabledSkills, row.name)}
                overridden={
                  isProjectScope &&
                  targets.some(
                    (candidate) =>
                      candidate.projectId !== null &&
                      Object.keys(
                        target?.settings.projectSettingsOverrides[candidate.projectId]
                          ?.disabledSkills ?? {},
                      ).some((name) => name.toLowerCase() === row.name.toLowerCase()),
                  )
                }
                showProviders={skillReachesSomeProviders(row, enabledProviders.length)}
                canWrite={canWrite}
                onChange={(enabled) => setSkillDisabled(row.name, !enabled)}
              />
            ))}
          </SettingsSection>
        ))
      )}
      <p className="px-3 text-xs text-muted-foreground sm:px-4">
        {m(
          msg(
            "Turning a skill off hides it from Claude, Codex and OpenCode 1, and from the composer's\n        skill menu. Cursor, Grok, Antigravity, Pi, Muse and OpenCode 2 may still load it on their\n        own. Changes apply to new sessions.",
          ),
        )}
      </p>
    </>
  );
}

function SkillSettingsRow({
  row,
  disabled,
  overridden,
  showProviders,
  canWrite,
  onChange,
}: {
  readonly row: SkillRow;
  readonly disabled: boolean;
  readonly overridden: boolean;
  readonly showProviders: boolean;
  readonly canWrite: boolean;
  readonly onChange: (enabled: boolean) => void;
}) {
  const m = useMessages();
  const lockedOff = row.disabledByProvider;
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono">{row.name}</span>
          {overridden ? (
            <Badge variant="info" size="sm">
              {m(msg("This project"))}
            </Badge>
          ) : null}
        </span>
      }
      description={
        lockedOff
          ? m(msg("Turned off in the agent's own settings."))
          : (row.description ?? row.paths[0] ?? undefined)
      }
      className={disabled || lockedOff ? "[&_h3]:text-muted-foreground" : undefined}
      control={
        <>
          {showProviders ? (
            <span className="flex items-center gap-1">
              {row.providers.map((provider) => (
                <Tooltip key={provider.instanceId}>
                  <TooltipTrigger render={<span className="inline-flex" />}>
                    <ProviderInstanceIcon
                      driverKind={provider.driver}
                      displayName={provider.displayName}
                      badgeContent="none"
                      className="size-4"
                    />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{provider.displayName}</TooltipPopup>
                </Tooltip>
              ))}
            </span>
          ) : null}
          <Switch
            aria-label={`${row.name} skill`}
            checked={!disabled && !lockedOff}
            disabled={!canWrite || lockedOff}
            onCheckedChange={onChange}
          />
        </>
      }
    />
  );
}

const toolsTargetKey = (target: Pick<ToolsTarget, "environmentId" | "projectId">) =>
  JSON.stringify([target.environmentId, target.projectId]);

type ServerEditor = { readonly targets: ReadonlyArray<ToolsTarget> } & (
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly row: McpServerRow }
);

function McpServersPanel({
  persist,
  pluginsOnly = false,
}: {
  readonly persist: ReturnType<typeof usePersistToolsPatch>;
  readonly pluginsOnly?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const searchableSetting = useSearchableSetting();
  const targets = useToolsTargets();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const managers = useEnvironmentsWithScope(connectedEnvironments, AuthProvidersManageScope);
  const canManageServers =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((environment) => managers.has(environment.environmentId));
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const projectId = isProjectScope ? (target?.projectId ?? null) : null;
  const environmentSettings = target
    ? connectedEnvironments.find(
        (environment) => environment.environmentId === target.environmentId,
      )?.serverConfig?.settings
    : undefined;
  const rows = listMcpServerRows({
    environment: environmentSettings?.mcpServers ?? {},
    project:
      projectId === null
        ? null
        : (environmentSettings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}),
  });
  // Sign-ins belong to one environment; with several targets the selected one is shown.
  const oauthStatus = useEnvironmentQuery(
    target
      ? serverEnvironment.mcpOAuthStatus({
          environmentId: target.environmentId,
          input: projectId === null ? {} : { projectId },
        })
      : null,
  );
  const oauthControl = (row: McpServerRow) =>
    target && row.config.transport.type === "http" && row.config.transport.auth ? (
      <McpOAuthSignIn
        environmentId={target.environmentId}
        projectId={projectId}
        server={row.name}
        status={oauthStatus.data?.[row.name]}
        canManage={canManageServers}
        onChanged={oauthStatus.refresh}
      />
    ) : null;
  const [editor, setEditor] = useState<ServerEditor | null>(null);
  const [removing, setRemoving] = useState<McpServerRow | null>(null);
  // A successful destination may already have moved its secrets; retry only the failed ones.
  const [saveProgress, setSaveProgress] = useState<{
    editor: ServerEditor | null;
    completed: ReadonlySet<string>;
  }>({
    editor: null,
    completed: new Set(),
  });
  const scopeLabel = isProjectScope
    ? scope.kind === "project" || scope.kind === "checkout"
      ? scope.group.displayName
      : ""
    : scope.kind === "environment"
      ? scope.label
      : "every environment";

  const writeServer = async (
    name: string,
    transport: McpServerTransport,
    enabled: boolean,
    previousName?: string,
  ) => {
    const completed = new Set(saveProgress.editor === editor ? saveProgress.completed : []);
    const writeTargets = (editor?.targets ?? targets).filter(
      (target) => !completed.has(toolsTargetKey(target)),
    );
    const initial = editor?.mode === "edit" ? editor.row.config.transport : undefined;
    const renamedFrom = previousName !== name ? previousName : undefined;
    try {
      for (const target of writeTargets) {
        const settings = appAtomRegistry.get(
          serverEnvironment.configValueAtom(target.environmentId),
        )?.settings;
        const existing =
          target.projectId === null
            ? settings?.mcpServers
            : settings?.projectSettingsOverrides[target.projectId]?.mcpServers;
        mcpServerForTarget(
          { enabled, transport },
          initial,
          existing?.[previousName ?? name],
          renamedFrom,
          {
            name,
            ...(previousName !== undefined ? { previousName } : {}),
            servers: existing ?? {},
          },
        );
      }
    } catch (error) {
      toastManager.add({
        type: "warning",
        title: m(msg("Tools not saved")),
        description: error instanceof Error ? error.message : m(msg("Could not update tools.")),
      });
      return { saved: false, partial: completed.size > 0 };
    }
    const saved = await persist(
      ({ settings, projectId: targetProject }) => {
        const existing =
          targetProject === null
            ? settings.mcpServers
            : (settings.projectSettingsOverrides[targetProject]?.mcpServers ?? {});
        // An edit changes the server where it exists; it does not create a copy,
        // without the stored secrets, on a target that never had it.
        if (previousName !== undefined && existing[previousName]?.transport === undefined) {
          return null;
        }
        const targetConfig = mcpServerForTarget(
          { enabled, transport },
          initial,
          existing[previousName ?? name],
          renamedFrom,
          { name, ...(previousName !== undefined ? { previousName } : {}), servers: existing },
        );
        if (targetProject === null) {
          return {
            mcpServers: {
              ...(previousName !== undefined && previousName !== name
                ? { [previousName]: null }
                : {}),
              [name]: targetConfig,
            },
          };
        }
        const entries: Record<string, McpServerProjectOverride> = { ...existing };
        if (previousName !== undefined && previousName !== name) delete entries[previousName];
        entries[name] = targetConfig;
        return projectOverridePatch(settings, targetProject, "mcpServers", entries);
      },
      (target) => {
        completed.add(toolsTargetKey(target));
        setSaveProgress({ editor, completed: new Set(completed) });
      },
      writeTargets,
    );
    return { saved, partial: completed.size > 0 };
  };

  const setEnabled = (row: McpServerRow, enabled: boolean) =>
    persist(({ settings, projectId: targetProject }) => {
      if (targetProject === null) {
        const current = settings.mcpServers[row.name];
        return current ? { mcpServers: { [row.name]: { ...current, enabled } } } : null;
      }
      const entries: Record<string, McpServerProjectOverride> = {
        ...settings.projectSettingsOverrides[targetProject]?.mcpServers,
      };
      const own = entries[row.name];
      const inherited = settings.mcpServers[row.name];
      if (own?.transport !== undefined) {
        entries[row.name] = { ...own, enabled };
      } else if (inherited !== undefined && inherited.enabled === enabled) {
        // Back to the environment's value: no override needed.
        delete entries[row.name];
      } else {
        entries[row.name] = { enabled };
      }
      return projectOverridePatch(settings, targetProject, "mcpServers", entries);
    });

  const remove = (row: McpServerRow) =>
    persist(({ settings, projectId: targetProject }) => {
      if (targetProject === null) return { mcpServers: { [row.name]: null } };
      const entries: Record<string, McpServerProjectOverride> = {
        ...settings.projectSettingsOverrides[targetProject]?.mcpServers,
      };
      delete entries[row.name];
      return projectOverridePatch(settings, targetProject, "mcpServers", entries);
    });

  const resetSwitch = (row: McpServerRow) =>
    persist(({ settings, projectId: targetProject }) => {
      if (targetProject === null) return null;
      const entries = withoutProjectServerSwitch(
        settings.projectSettingsOverrides[targetProject]?.mcpServers ?? {},
        row.name,
      );
      return entries === null
        ? null
        : projectOverridePatch(settings, targetProject, "mcpServers", entries);
    });

  const ownRows = pluginsOnly
    ? rows.filter((row) => row.config.plugin !== undefined)
    : isProjectScope
      ? rows.filter((row) => row.origin === "project")
      : rows;
  const inheritedRows = isProjectScope ? rows.filter((row) => row.origin !== "project") : [];
  const canEditServers =
    canManageServers && targets.length > 0 && (!isProjectScope || canWriteSettings);
  const signInAgain = rows
    .filter((row) => oauthStatus.data?.[row.name]?.status === "needs-auth")
    .map((row) => row.name);

  const paused = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.settings.gmackoPortalOnly,
  );
  if (paused.length > 0 && paused.length === connectedEnvironments.length) {
    if (pluginsOnly) return null;
    return (
      <SettingsSection {...searchableSetting("tools-mcp-servers")} title={gt`MCP servers`}>
        <SettingsRow
          title={gt`Only the portal and local T3 tools are available`}
          description={gt`Other servers are saved. To use them again, turn off portal-only access in the MCP settings for each environment.`}
        />
      </SettingsSection>
    );
  }
  if (pluginsOnly && ownRows.length === 0) return null;
  return (
    <>
      {paused.length > 0 ? (
        <Alert variant="info">
          <AlertTitle>{gt`Some environments use only the portal and local T3 tools`}</AlertTitle>
          <AlertDescription>
            {gt`Changes are saved but paused for agents on ${{ environments: paused.map((environment) => environment.label).join(", ") }}.`}
          </AlertDescription>
        </Alert>
      ) : null}
      {signInAgain.length > 0 ? (
        <Alert variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>{gt`Sign in again`}</AlertTitle>
          <AlertDescription>
            {gt`${plural({ count: signInAgain.length }, { "=1": part`${{ servers: signInAgain.join(", ") }} stopped renewing its sign-in. Agents can't use its tools until you reconnect below.`, other: part`${{ servers: signInAgain.join(", ") }} stopped renewing their sign-ins. Agents can't use their tools until you reconnect below.` })}`}
          </AlertDescription>
        </Alert>
      ) : null}
      <SettingsSection
        {...searchableSetting("tools-mcp-servers")}
        title={
          pluginsOnly
            ? m(msg("Plugins"))
            : isProjectScope
              ? m(msg("This project"))
              : m(msg("MCP servers"))
        }
        headerAction={
          canEditServers && !pluginsOnly ? (
            <Button size="xs" variant="outline" onClick={() => setEditor({ mode: "add", targets })}>
              <PlusIcon className="size-3" aria-hidden />
              {m(msg("Add server"))}
            </Button>
          ) : null
        }
      >
        {ownRows.length === 0 ? (
          <SettingsRow
            title={
              isProjectScope ? m(msg("No servers just for this project")) : m(msg("No servers yet"))
            }
            description={
              isProjectScope
                ? m(
                    msg(
                      "Add one here to give only this project's agents a server, or to point a shared server at a different account.",
                    ),
                  )
                : m(
                    msg(
                      "Servers added here reach supported agents, next to the servers each agent already loads from its own config.",
                    ),
                  )
            }
          />
        ) : (
          ownRows.map((row) => (
            <McpServerSettingsRow
              key={row.name}
              row={row}
              // The environment's own switch is part of the server definition.
              canSwitch={isProjectScope ? canWriteSettings : canEditServers}
              canEdit={canEditServers}
              oauthControl={oauthControl(row)}
              onEnabledChange={(enabled) => setEnabled(row, enabled)}
              onEdit={() => setEditor({ mode: "edit", row, targets })}
              onRemove={() => setRemoving(row)}
            />
          ))
        )}
      </SettingsSection>
      {isProjectScope && inheritedRows.length > 0 ? (
        <SettingsSection title={m(msg("Inherited"))}>
          {inheritedRows.map((row) => (
            <McpServerSettingsRow
              key={row.name}
              row={row}
              canSwitch={canWriteSettings}
              canEdit={false}
              oauthControl={oauthControl(row)}
              onEnabledChange={(enabled) => setEnabled(row, enabled)}
              {...(row.origin === "project-switch" ? { onReset: () => resetSwitch(row) } : {})}
            />
          ))}
        </SettingsSection>
      ) : null}
      {!canManageServers && connectedEnvironments.length > 0 ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {m(
            msg(
              "Adding or editing servers needs permission to manage providers on this environment.",
            ),
          )}
        </p>
      ) : (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {m(
            msg(
              "Supported agents discover enabled servers through t3code-gmacko. Restart the agent session if a change doesn't appear.",
            ),
          )}
        </p>
      )}
      {editor ? (
        <ScopedMcpServerDialog
          open
          onOpenChange={(open) => {
            if (!open) setEditor(null);
          }}
          scopeLabel={scopeLabel}
          initial={
            editor.mode === "edit" ? { name: editor.row.name, config: editor.row.config } : null
          }
          takenNames={
            // Every target, not only the one shown: a name another environment
            // already uses would otherwise overwrite its server and secrets.
            new Set(
              editor.targets
                .filter(
                  (target) =>
                    saveProgress.editor !== editor ||
                    !saveProgress.completed.has(toolsTargetKey(target)),
                )
                .flatMap((writeTarget) => {
                  const settings = connectedEnvironments.find(
                    (environment) => environment.environmentId === writeTarget.environmentId,
                  )?.serverConfig?.settings;
                  const servers =
                    writeTarget.projectId === null
                      ? settings?.mcpServers
                      : Object.fromEntries(
                          Object.entries(
                            settings?.projectSettingsOverrides[writeTarget.projectId]?.mcpServers ??
                              {},
                          ).filter(([, entry]) => entry.transport !== undefined),
                        );
                  return Object.keys(servers ?? {});
                })
                .filter((name) => editor.mode === "add" || name !== editor.row.name),
            )
          }
          onSave={async ({ name, transport }) => {
            const result = await writeServer(
              name,
              transport,
              editor.mode === "edit" ? editor.row.config.enabled : true,
              editor.mode === "edit" ? editor.row.name : undefined,
            );
            if (result.saved) setEditor((current) => (current === editor ? null : current));
            return result;
          }}
        />
      ) : null}
      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {m(msg("Remove"))}
              {removing?.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.replacesEnvironment
                ? m(
                    msg(
                      "New agent sessions use the environment configuration again, and this project's stored secrets are deleted. To stop using this server, turn off its inherited project switch.",
                    ),
                  )
                : m(
                    msg(
                      "New agent sessions stop getting this server, and its stored secrets are deleted.",
                    ),
                  )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(msg("Cancel"))}
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (removing) remove(removing);
                setRemoving(null);
              }}
            >
              {m(msg("Remove"))}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function McpServerSettingsRow({
  row,
  canSwitch,
  canEdit,
  oauthControl,
  onEnabledChange,
  onEdit,
  onRemove,
  onReset,
}: {
  readonly row: McpServerRow;
  readonly canSwitch: boolean;
  readonly canEdit: boolean;
  readonly oauthControl: ReactNode;
  readonly onEnabledChange: (enabled: boolean) => void;
  readonly onEdit?: () => void;
  readonly onRemove?: () => void;
  readonly onReset?: () => void;
}) {
  const m = useMessages();
  const transport = row.config.transport;
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{row.name}</span>
          <Badge variant="outline" size="sm">
            {transport.type === "stdio" ? m(msg("Command")) : "URL"}
          </Badge>
          {row.replacesEnvironment ? (
            <Badge variant="info" size="sm">
              {m(msg("Replaces environment's"))}
            </Badge>
          ) : null}
          {row.origin === "project-switch" ? (
            <Badge variant="info" size="sm">
              {row.config.enabled ? m(msg("On")) : m(msg("Off"))}
              {m(msg("for this project"))}
            </Badge>
          ) : null}
          {row.config.plugin ? (
            <Badge variant="outline" size="sm">
              {m(msg("From plugin"))}
              {row.config.plugin.displayName}
            </Badge>
          ) : null}
        </span>
      }
      description={
        <span className="break-all font-mono">{mcpServerTransportSummary(transport)}</span>
      }
      className={row.config.enabled ? undefined : "[&_h3]:text-muted-foreground"}
      control={
        <>
          {oauthControl}
          {onReset ? (
            <Button size="xs" variant="ghost" onClick={onReset} disabled={!canSwitch}>
              {m(msg("Reset"))}
            </Button>
          ) : null}
          {canEdit && onEdit && onRemove && row.config.plugin === undefined ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button size="icon-sm" variant="ghost-muted" aria-label={`${row.name} options`} />
                }
              >
                <MoreHorizontalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={onEdit}>{m(msg("Edit"))}</MenuItem>
                <MenuItem variant="destructive" onClick={onRemove}>
                  {m(msg("Remove"))}
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
          <Switch
            aria-label={`${row.name} server`}
            checked={row.config.enabled}
            disabled={!canSwitch}
            onCheckedChange={onEnabledChange}
          />
        </>
      }
    />
  );
}
