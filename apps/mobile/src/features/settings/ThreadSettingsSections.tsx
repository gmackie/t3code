import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { T, useGT, msg, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  type ServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts/settings";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";

import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";

import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cloudAuthMode, useCloudAuth } from "../cloud/cloudAuth";
import { openAccount } from "../layout/account-presentation";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { useEnvironments } from "../../state/environments";

import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { ClefRankingSection } from "./ClefRankingSection";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";

import { useHiddenSettingsState } from "./useHiddenSettings";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { isLoaded, isSignedIn } = useCloudAuth();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const hiddenSettings = useHiddenSettingsState();
  const { environments } = useEnvironments();
  const connected = environments.some(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig != null,
  );

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;

  return (
    <SettingsScreen title={gt`Labs`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {preferences.value.labsWarningAccepted ? null : (
          <Notice
            tone="warning"
            icon="exclamationmark.triangle"
            title={gt`These are EXPERIMENTAL features.`}
            message={gt`Things here can break, change and disappear at any point`}
            dismissLabel={gt`Dismiss`}
            onDismiss={() => void savePreferences({ labsWarningAccepted: true })}
          />
        )}
        {/* First, so opening Labs with the search phrase shows it without scrolling. */}
        {hiddenSettingsVisible(hiddenSettings) ? (
          <View className="gap-3">
            <SettingsSection title={m(hiddenSettingsTitle)}>
              <SettingsSwitchRow
                icon="text.bubble"
                label={gt`Fold background updates`}
                value={hiddenSettings.foldBackgroundUpdates}
                onValueChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
              />
            </SettingsSection>
            <Text className="px-2 text-sm text-foreground-muted">
              {gt`Collapse short subagent and PR updates once a newer reply arrives.`}
            </Text>
            {hiddenSettingInUse(hiddenSettings) ? null : (
              <Button
                label={gt`Hide again`}
                tone="secondary"
                onPress={() => void savePreferences({ hiddenSettingsUnlocked: false })}
              />
            )}
          </View>
        ) : null}
        <View className="gap-3">
          <SettingsSection title={gt`Sidebar`}>
            <SettingsSwitchRow
              icon="folder"
              label={gt`Boring sidebar (group by project)`}
              value={preferences.value.boringSidebarEnabled === true}
              onValueChange={(value) => {
                void savePreferences({ boringSidebarEnabled: value });
              }}
            />
          </SettingsSection>
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
          </Text>
        </View>
        <QuestionSettingsSection />
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Connect an environment or select one in the filter to see server settings.`}
          </Text>
        ) : null}
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Thread groups`}
          icon="square.grid.2x2"
          capability="threadGroups"
          setting="threadGroupsEnabled"
          description={
            Platform.OS === "ios"
              ? gt`Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.`
              : gt`Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.`
          }
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Guest links`}
          icon="link"
          setting="guestSharingEnabled"
          description={gt`Share a thread through gmackonnect with a guest who can watch live and send messages for you to approve. Turning this off stops all guest links.`}
          signIn={
            cloudAuthMode !== null && (!isLoaded || !isSignedIn)
              ? { loading: !isLoaded, onPress: openAccount }
              : undefined
          }
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Workflows`}
          icon="play.fill"
          setting="workflowsEnabled"
          description={gt`Run workflows from this server’s T3 home folder. Turning this off pauses runs until you turn it back on.`}
        />
        <ClefRankingSection />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Fast worktree checkout`}
          icon="bolt.circle"
          capability="fastWorktreeCheckout"
          setting="fastWorktreeCheckout"
          description={gt`On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Simlock device hosts`}
          icon="iphone"
          setting="simlockDeviceHostsEnabled"
          description={gt`Use a Simlock pool configured in Devices on web or desktop. This feature is in alpha.`}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Keep agents on the Simlock pool`}
          icon="desktopcomputer"
          setting="agentDevicesAvoidLocal"
          description={gt`When Simlock is on, agents try the pool, then SSH hosts, before local devices unless you request one by name.`}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Delete old tool calls`}
          icon="trash"
          capability="deleteOldToolCalls"
          setting="deleteOldToolCalls"
          description={gt`Permanently delete outdated tool calls from old threads.`}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`MCP gateway`}
          icon="server.rack"
          setting="mcpGatewayEnabled"
          description={gt`T3 Code handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once T3 Code knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.`}
        />
        {connected ? null : (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Connect an environment to try its betas.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  const pageTargets = resolveMobileSettingsTargets(selectedTargets, projectMembers);
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    pageTargets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
      sidebarAutoSettleKeepPullRequests?: boolean;
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const managed = (...keys: string[]) => managedSettingReason(displayTargets, keys, m);
  const disabledFor = (...keys: string[]) => disabled || managed(...keys) !== undefined;
  const inactiveDays = displayTargets.flatMap(
    ({ settings }) => settings.sidebarAutoSettleAfterDays ?? [],
  );
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  const afterDays = inactiveDays[0] ?? AUTO_SETTLE_DEFAULT_DAYS;
  const settlesInactive = inactiveDays.length === displayTargets.length;
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inactiveDays.length > 0 &&
    pageTargets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );
  const switchRow = (
    key:
      | "autoResumeLimitedThreads"
      | "snoozeLimitedThreads"
      | "sidebarAutoSettleOnMerge"
      | "sidebarAutoSettleKeepPullRequests",
    icon: ComponentProps<typeof ScopedSwitchRow>["icon"],
    label: string,
    description: string,
  ) => (
    <ScopedSwitchRow
      icon={icon}
      label={label}
      description={description}
      state={{
        ...settingSwitch(displayTargets, (settings) => settings[key], managed(key), m),
        disabled: disabledFor(key),
      }}
      saving={false}
      onChange={(value) => writeToAll({ [key]: value })}
    />
  );

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection
          separated
          title={gt`Usage limits`}
          footer={gt`Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.`}
        >
          {switchRow(
            "autoResumeLimitedThreads",
            "clock",
            gt`Resume threads`,
            gt`When their limits reset`,
          )}
          {switchRow(
            "snoozeLimitedThreads",
            "alarm",
            gt`Snooze threads`,
            gt`Until their limits reset`,
          )}
        </SettingsSection>
      ) : null}
      <SettingsSection separated title={gt`Auto-settle`}>
        {switchRow(
          "sidebarAutoSettleOnMerge",
          PullRequestGlyph.merged,
          gt`Merged threads`,
          gt`When the pull request merges`,
        )}
        <ScopedSwitchRow
          icon="clock"
          label={gt`Inactive threads`}
          description={gt`After days without activity`}
          state={{
            ...settingSwitch(
              displayTargets,
              (settings) => settings.sidebarAutoSettleAfterDays !== null,
              managed("sidebarAutoSettleAfterDays"),
              m,
            ),
            disabled: disabledFor("sidebarAutoSettleAfterDays"),
          }}
          saving={false}
          onChange={(on) => writeToAll({ sidebarAutoSettleAfterDays: on ? afterDays : null })}
        />
        {settlesInactive ? (
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            <View className="size-6" />
            <Text textRole="body" className="flex-1 text-foreground">
              {gt`Inactive days`}
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
        {offersKeepPullRequests
          ? switchRow(
              "sidebarAutoSettleKeepPullRequests",
              PullRequestGlyph.pullRequest,
              gt`Keep threads with a PR`,
              gt`Until it merges or closes`,
            )
          : null}
      </SettingsSection>
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt`Across environments`}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt`Apply auto-settle defaults`}
              tone="secondary"
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

export function SidebarSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Sidebar`}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Working section`}
          value={workingShelfEnabled}
          onValueChange={(value) => {
            void savePreferences({ workingShelfEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Fold working and monitoring threads into a Working section. They return to the top of the
          list when they need you. While this is on, active threads are ordered by time and cannot
          be moved.
        </T>
      </Text>
      <SettingsSection>
        <SettingsSwitchRow
          icon="folder"
          label={gt`Boring sidebar (group by project)`}
          value={boringSidebarEnabled}
          onValueChange={(value) => {
            void savePreferences({ boringSidebarEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Organize threads into project folders, similar to ${{ claudeCode: "Claude Code" }} and ${{ codex: "Codex" }}.`}
      </Text>
    </View>
  );
}

export function NewThreadSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const useLastProject =
    AsyncResult.isSuccess(preferences) && preferences.value.useLastProjectForNewThreads === true;

  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt`Use last project`}
        subtitle={gt`Start new threads in the last project you used on this device.`}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "mcpGatewayEnabled"
  | "simlockDeviceHostsEnabled"
  | "agentDevicesAvoidLocal"
  | "backgroundCompactionEnabled";

/** One switch per selected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  targets,
  title,
  icon,
  capability,
  setting,
  description,
  signIn,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "deleteOldToolCalls" | "threadGroups" | "fastWorktreeCheckout";
  readonly setting: MachineBetaSetting;
  readonly description: string;
  readonly signIn?: { readonly loading: boolean; readonly onPress: () => void } | undefined;
}) {
  const gt = useGT();
  const supported =
    capability === undefined
      ? targets
      : targets.filter(
          (environment) => environment.serverConfig.environment.capabilities[capability] === true,
        );
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map((environment) => (
          <MachineBetaRow
            key={environment.environmentId}
            environment={environment}
            icon={icon}
            setting={setting}
            signInRequired={signIn !== undefined}
          />
        ))}
        {signIn ? <ListActionRow label={gt`Sign in`} {...signIn} /> : null}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}

function MachineBetaRow({
  environment,
  icon,
  setting,
  signInRequired,
}: {
  readonly environment: SettingsTarget;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly setting: MachineBetaSetting;
  readonly signInRequired: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    environmentId,
    serverConfig: { settings, managedPolicy },
  } = environment;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  const enabled = settings[setting];
  // Guests arrive through Connect. Losing access must not prevent turning sharing off.
  const connectDenial =
    setting === "guestSharingEnabled" && !enabled
      ? managedCapabilityDenial(managedPolicy, "connect", m)
      : undefined;
  const subtitle = isManagedSettingPath(managedPolicy, setting)
    ? gt`Managed by ${{ organization: managedPolicy?.organization }}.`
    : connectDenial;
  const locked = !canWrite || !canUpdate;
  const disabled = locked || subtitle !== undefined || (!enabled && signInRequired);
  return (
    <>
      <SettingsSwitchRow
        icon={icon}
        label={environment.label}
        {...(subtitle ? { subtitle } : {})}
        value={enabled}
        disabled={disabled}
        onValueChange={(value) => {
          if (!disabled)
            void updateSettings({ environmentId, input: { patch: { [setting]: value } } });
        }}
      />
      {setting === "workflowsEnabled" && enabled ? (
        <WorkflowRetentionRows
          environment={environment}
          locked={locked}
          onSave={(workflowSkippedRunsKept) =>
            void updateSettings({ environmentId, input: { patch: { workflowSkippedRunsKept } } })
          }
        />
      ) : null}
    </>
  );
}

function WorkflowRetentionRows({
  environment,
  locked,
  onSave,
}: {
  readonly environment: SettingsTarget;
  readonly locked: boolean;
  readonly onSave: (value: number) => void;
}) {
  const gt = useGT();
  const { settings, managedPolicy } = environment.serverConfig;
  const kept = settings.workflowSkippedRunsKept;
  const managed = isManagedSettingPath(managedPolicy, "workflowSkippedRunsKept");
  const disabled = locked || managed;
  const label = gt`Skipped runs kept`;
  const range = gt`Enter a whole number from 0 to ${{ max: MAX_WORKFLOW_SKIPPED_RUNS_KEPT }}.`;
  return (
    <>
      <ListActionRow
        label={label}
        description={
          managed
            ? gt`Managed by ${{ organization: managedPolicy?.organization }}.`
            : gt`Choose how many skipped runs each workflow keeps. Older skipped runs are deleted.`
        }
        detail={String(kept)}
        disabled={disabled}
        onPress={() =>
          Dialog.prompt({
            title: label,
            message: range,
            initialValue: String(kept),
            confirmText: gt`Save`,
            onConfirm: (raw) => {
              const text = raw.trim();
              const value = Number(text);
              if (!/^\d+$/.test(text) || value > MAX_WORKFLOW_SKIPPED_RUNS_KEPT) {
                Dialog.alert(label, range);
                return;
              }
              if (value !== kept) onSave(value);
            },
          })
        }
      />
      {kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
        <ListActionRow
          label={gt`Reset skipped runs kept`}
          detail={String(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT)}
          disabled={disabled}
          onPress={() => onSave(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT)}
        />
      ) : null}
    </>
  );
}

function QuestionSettingsSection() {
  const m = useMessages();

  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  return (
    <SettingsSection title={m(msg("Questions"))}>
      <SettingsSwitchRow
        icon="list.number"
        label={m(msg("One question at a time"))}
        subtitle={m(
          msg(
            "Use Back and Next in compact and expanded views. Turn off to scroll through all questions.",
          ),
        )}
        value={
          !AsyncResult.isSuccess(preferencesResult) ||
          preferencesResult.value.questionNavigationEnabled !== false
        }
        onValueChange={(value) => savePreferences({ questionNavigationEnabled: value })}
      />
    </SettingsSection>
  );
}
