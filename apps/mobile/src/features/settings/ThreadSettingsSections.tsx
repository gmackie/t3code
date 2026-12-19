import { useNavigation } from "@react-navigation/native";
import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { T, useGT, msg, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  type AgentFeedbackMode,
  AuthSettingsWriteScope,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  isManagedSettingPath,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { cloudAuthMode, useCloudAuth } from "../cloud/cloudAuth";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { ClefRankingSection } from "./ClefRankingSection";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { isLoaded, isSignedIn } = useCloudAuth();
  const navigation = useNavigation();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;
  if (preferences.value.labsWarningAccepted !== true) {
    return (
      <SettingsScreen title={gt`Labs`}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="gap-9 px-8 pt-8 pb-6"
        >
          <View className="items-center gap-5">
            <SymbolView name="flask" size={44} tintColorClassName="accent-warning-foreground" />
            <Text className="text-center text-2xl font-t3-bold text-foreground">
              {gt`Labs features are not stable`}
            </Text>
          </View>
          <View className="gap-6">
            <LabsWarningPoint
              icon="hammer"
              title={gt`Still being built`}
              body={gt`Features here can change or go away in any update.`}
            />
            <LabsWarningPoint
              icon="exclamationmark.triangle"
              title={gt`Things can break`}
              body={gt`Some act on your threads and machines, so expect rough edges.`}
            />
            <LabsWarningPoint
              icon="slider.horizontal.3"
              title={gt`You stay in control`}
              body={gt`Turn on only what you want to try. You can turn any of them off here later.`}
            />
          </View>
        </ScrollView>
        <View className="px-6 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 18) + 6 }}>
          <Button
            tone="primary"
            fullWidth
            label={gt`I understand`}
            onPress={() => {
              void savePreferences({ labsWarningAccepted: true });
            }}
          />
        </View>
      </SettingsScreen>
    );
  }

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
        <View className="gap-3">
          <SettingsSection title={gt`Sidebar`}>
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
          description={gt`Keep a machine's related threads together in the thread list, with threads from other projects and machines. Its agents can read and change groups. Turn it on for each machine. Create and edit groups on web or desktop.`}
        />
        <MachineBetaSection
          targets={selectedTargets}
          title={gt`Guest links`}
          icon="link"
          setting="guestSharingEnabled"
          description={gt`Share a thread through gmackonnect with a guest who can watch live and send messages for you to approve. Turning this off stops all guest links.`}
          signIn={
            cloudAuthMode !== null && (!isLoaded || !isSignedIn)
              ? { loading: !isLoaded, onPress: () => navigation.navigate("SettingsAuth") }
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
          title={gt`MCP gateway`}
          icon="point.3.connected.trianglepath.dotted"
          setting="mcpGatewayEnabled"
          description={gt`Let T3 Code sign agents in to HTTP MCP servers. Open threads switch over when their agent restarts.`}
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
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        <AgentFeedbackSection targets={selectedTargets} />
      </ScrollView>
    </SettingsScreen>
  );
}

function LabsWarningPoint(props: {
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly title: string;
  readonly body: string;
}) {
  return (
    <View className="flex-row gap-4">
      <SymbolView name={props.icon} size={26} tintColorClassName="accent-primary-text" />
      <View className="flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground">{props.title}</Text>
        <Text className="text-base text-foreground-muted">{props.body}</Text>
      </View>
    </View>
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
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    resolveMobileSettingsTargets(selectedTargets, projectMembers).every((target) =>
      writableEnvironments.has(target.environment.environmentId),
    );
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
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
  const disabledFor = (...keys: string[]) =>
    disabled || managedSettingReason(displayTargets, keys) !== undefined;
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection title={gt`Usage limits`}>
          <SettingsSwitchRow
            icon="clock"
            label={gt`Resume after usage limits`}
            subtitle={gt`Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.`}
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabledFor("autoResumeLimitedThreads")}
            onValueChange={(value) => writeToAll({ autoResumeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label={gt`Snooze until limits reset`}
            subtitle={gt`Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.`}
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabledFor("snoozeLimitedThreads")}
            onValueChange={(value) => writeToAll({ snoozeLimitedThreads: value })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Auto-settle`}>
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label={gt`Auto-settle merged threads`}
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabledFor("sidebarAutoSettleOnMerge")}
          onValueChange={(value) => writeToAll({ sidebarAutoSettleOnMerge: value })}
        />
        <SettingsSwitchRow
          icon="clock"
          label={gt`Auto-settle inactive threads`}
          value={afterDays !== null}
          disabled={disabledFor("sidebarAutoSettleAfterDays")}
          onValueChange={(value) =>
            writeToAll({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
            <View className="w-[22px] android:w-6" />
            <Text className="flex-1 text-foreground text-lg android:text-base">
              <T>Inactive days</T>
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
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

export function WorkingSectionSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;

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
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "mcpGatewayEnabled"
  | "simlockDeviceHostsEnabled"
  | "agentDevicesAvoidLocal"
  | "backgroundCompactionEnabled";

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly label: string;
  readonly description: string;
}> = [
  { mode: "off", label: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    label: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    label: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

/** One choice list per connected machine that offers it, since each machine's own setting decides. */
function AgentFeedbackSection({ targets }: { readonly targets: readonly SettingsTarget[] }) {
  const gt = useGT();
  const m = useMessages();
  const supported = targets.filter(
    (environment) => environment.serverConfig.environment.capabilities.agentFeedback === true,
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "agentFeedback beta update",
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      {supported.map((environment) => {
        const policy = environment.serverConfig.managedPolicy;
        const managed = isManagedSettingPath(policy, "agentFeedback");
        const mode = environment.serverConfig.settings.agentFeedback.mode;
        return (
          <SettingsSection
            key={environment.environmentId}
            title={
              supported.length === 1
                ? gt`Beta: Agent feedback`
                : gt`Beta: Agent feedback · ${{ label: environment.label }}`
            }
            {...(managed
              ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` }
              : {})}
          >
            {AGENT_FEEDBACK_CHOICES.map((choice, index) => (
              <SettingsChoiceRow
                key={choice.mode}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={mode === choice.mode}
                separated={index > 0}
                disabled={managed || !writable.has(environment.environmentId)}
                onPress={() =>
                  void updateSettings({
                    environmentId: environment.environmentId,
                    input: { patch: { agentFeedback: { mode: choice.mode } } },
                  })
                }
              />
            ))}
          </SettingsSection>
        );
      })}
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Reports go to the T3 team. A report you ask for is shown to you first in a card, with an
          outline of recent turns. Turn on Include the conversation there to add the messages of the
          turns the report is about.
        </T>
      </Text>
    </View>
  );
}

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
  readonly capability?: "fastWorktreeCheckout" | "threadGroups";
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
