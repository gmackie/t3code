import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  clefRankingSettings,
  isClefAccountId,
  isClefApiToken,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, prompt, promptSecrets } from "../../ui/uikit.ts";
import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { type SettingsTarget, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { parseWorkflowSkippedRunsKept } from "./scopedServerSettings.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "mcpGatewayEnabled"
  | "simlockDeviceHostsEnabled"
  | "agentDevicesAvoidLocal";

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId,
    input: { patch },
  });

/** apps/mobile's Labs page: per-machine betas, each machine's own setting deciding. */
export function LabsScreen() {
  const m = useMessages();
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const noticeDismissed = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const { selectedTargets: environments, availableTargets, selectAll } = useSettingsScopeFilter();
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const threadGroups = environments.filter(
    (entry) => entry.serverConfig.environment.capabilities.threadGroups,
  );
  const fastCheckout = environments.filter(
    (entry) => entry.serverConfig.environment.capabilities.fastWorktreeCheckout === true,
  );
  const oldToolCalls = environments.filter(
    (entry) => entry.serverConfig.environment.capabilities.deleteOldToolCalls === true,
  );
  const betaSection = (
    setting: MachineBetaSetting,
    title: string,
    footer: string,
    targets = environments,
  ) => {
    if (targets.length === 0) return null;
    const needsSignIn = setting === "guestSharingEnabled" && (!accountLoaded || !signedIn);
    return (
      <GroupedSection key={setting} title={m(msg`Beta: ${{ feature: title }}`)} footer={footer}>
        {targets.map((entry) => (
          <MachineBetaRow
            key={entry.environmentId}
            environment={entry}
            setting={setting}
            needsSignIn={needsSignIn}
          />
        ))}
        {needsSignIn ? (
          <GroupedRow
            title={m(msg`Sign in to ${{ product: "T3 Connect" }}`)}
            disabled={!accountLoaded}
            onPress={openAccount}
          />
        ) : null}
      </GroupedSection>
    );
  };
  return (
    <SettingsPage>
      {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
      <HiddenSettingsSection key="hidden" />
      <GroupedSection
        key="sidebar"
        title={m(msg("Sidebar"))}
        footer={m(
          msg(
            "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Boring sidebar (group by project)"))}
          value={boringSidebarEnabled}
          onChange={(value) => void savePreferences({ boringSidebarEnabled: value })}
        />
      </GroupedSection>
      {betaSection(
        "threadGroupsEnabled",
        m(msg("Thread groups")),
        m(
          Platform.OS === "ios"
            ? msg(
                "Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.",
              )
            : msg(
                "Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.",
              ),
        ),
        threadGroups,
      )}
      {betaSection(
        "guestSharingEnabled",
        m(msg("Guest links")),
        m(
          msg(
            "Share a thread through gmackonnect with a guest who can watch live and send messages for you to approve. Turning this off stops all guest links.",
          ),
        ),
      )}
      {betaSection(
        "workflowsEnabled",
        m(msg("Workflows")),
        m(
          msg(
            "Run workflows from this server’s T3 home folder. Turning this off pauses runs until you turn it back on.",
          ),
        ),
      )}
      {environments.map((entry) =>
        entry.serverConfig.settings.workflowsEnabled ? (
          <WorkflowRetention key={`retention:${entry.environmentId}`} environment={entry} />
        ) : null,
      )}
      {environments.map((entry) => (
        <ClefSettings key={`clef:${entry.environmentId}`} environment={entry} />
      ))}
      {environments.length > 0 ? (
        <Note key="clef-note">
          {m(
            msg(
              "Ranking sends the latest exchange and up to five suggestions to Cloudflare. Only the top suggestion appears. Claude makes an extra request. Workers AI charges may apply.",
            ),
          )}
        </Note>
      ) : null}
      {betaSection(
        "fastWorktreeCheckout",
        m(msg("Fast worktree checkout")),
        m(
          msg(
            "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
          ),
        ),
        fastCheckout,
      )}
      {betaSection(
        "simlockDeviceHostsEnabled",
        m(msg("Simlock device hosts")),
        m(
          msg(
            "Use a Simlock pool configured in Devices on web or desktop. This feature is in alpha.",
          ),
        ),
      )}
      {betaSection(
        "agentDevicesAvoidLocal",
        m(msg("Keep agents on the Simlock pool")),
        m(
          msg(
            "When Simlock is on, agents try the pool, then SSH hosts, before local devices unless you request one by name.",
          ),
        ),
      )}
      {betaSection(
        "deleteOldToolCalls",
        m(msg("Delete old tool calls")),
        m(
          msg(
            "Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.",
          ),
        ),
        oldToolCalls,
      )}
      {betaSection(
        "backgroundCompactionEnabled",
        m(msg("Background compaction")),
        m(backgroundCompactionDescription),
      )}
      {betaSection(
        "mcpGatewayEnabled",
        m(msg("MCP gateway")),
        m(
          msg(
            "T3 Code handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once T3 Code knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.",
          ),
        ),
      )}
      {environments.length === 0 ? (
        <Note key="empty">
          {m(msg("Connect an environment or select one in the filter to see server settings."))}
        </Note>
      ) : null}
      {environments.length === 0 && availableTargets.length > 0 ? (
        <GroupedSection key="select-all">
          <GroupedRow title={m(msg("All environments"))} onPress={selectAll} />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

function ClefSettings({ environment }: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  const { environmentId, serverConfig: config, label } = environment;
  const {
    settings,
    managedPolicy,
    environment: { capabilities },
  } = config;
  const writable = useSettingsWritable(environmentId);
  const [saving, setSaving] = useState(false);
  const { saved, fromEnv, supportsSetup, canRank, removePatch } = clefRankingSettings(
    settings,
    capabilities,
  );
  const rankingManaged = isManagedSettingPath(managedPolicy, "clefRankingEnabled");
  const canManage = writable && !isManagedSettingPath(managedPolicy, "clefCredentials");
  const locked = !writable || saving;
  const credentialsLocked = !supportsSetup || !canManage || saving;
  const write = async (patch: ServerSettingsPatch) => {
    if (locked || (patch.clefCredentials && credentialsLocked)) return;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag !== "Success") {
      alert(
        m(msg("Could not save settings")),
        m(msg("Check the environment connection and your settings permissions.")),
      );
    }
  };
  const edit = async () => {
    const account = m(msg("Cloudflare account ID"));
    const token = m(msg("Cloudflare API token"));
    const values = await promptSecrets({
      title: m(msg`Workers AI · ${{ environment: label }}`),
      message: m(msg("Use a Cloudflare API token with Workers AI access for this account.")),
      fields: [
        { label: account, placeholder: account, secure: false },
        { label: token, placeholder: token, secure: true },
      ],
      confirmText: saved ? m(msg("Replace")) : m(msg("Save")),
    });
    if (!values) return;
    const accountId = values[0]?.trim() ?? "";
    const apiToken = values[1]?.trim() ?? "";
    if (!isClefAccountId(accountId))
      return alert(account, m(msg("Enter a 32-character hexadecimal account ID.")));
    if (!isClefApiToken(apiToken)) return alert(token, m(msg("Enter a valid API token.")));
    await write({ clefCredentials: { accountId, apiToken } });
  };
  const remove = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Remove Workers AI credentials from ${{ environment: label }}?`),
      message: fromEnv
        ? m(msg("Ranking will use the server’s environment variables."))
        : m(msg("This turns off ranking for everyone on this server.")),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (confirmed) await write(removePatch);
  };
  return (
    <GroupedSection title={m(msg`Prompt suggestions · ${{ environment: label }}`)}>
      <ToggleRow
        title={m(msg("Suggest next prompt"))}
        value={settings.promptSuggestionsEnabled}
        disabled={locked || isManagedSettingPath(managedPolicy, "promptSuggestionsEnabled")}
        onChange={(value) => void write({ promptSuggestionsEnabled: value })}
      />
      <ToggleRow
        title={m(msg("Rank suggestions with Clef 2"))}
        value={settings.clefRankingEnabled}
        disabled={locked || rankingManaged || (!settings.clefRankingEnabled && !canRank)}
        onChange={(value) => void write({ clefRankingEnabled: value })}
      />
      <GroupedRow
        icon="cloud"
        title={saved || fromEnv ? m(msg("Manage Workers AI")) : m(msg("Set up Workers AI"))}
        subtitle={
          !supportsSetup
            ? m(msg("Update this server to configure Workers AI here."))
            : !canManage
              ? m(msg("Ask a server administrator to manage these credentials."))
              : saved
                ? m(msg("API token saved"))
                : fromEnv
                  ? m(msg("Using server environment variables"))
                  : m(msg("Add your Cloudflare account ID and API token."))
        }
        disabled={credentialsLocked}
        onPress={() => void edit()}
      />
      {saved ? (
        <GroupedRow
          icon="trash"
          title={m(msg("Remove Workers AI credentials"))}
          disabled={
            credentialsLocked || (rankingManaged && removePatch.clefRankingEnabled !== undefined)
          }
          onPress={() => void remove()}
        />
      ) : null}
    </GroupedSection>
  );
}

function useSettingsWritable(environmentId: EnvironmentId) {
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  return canWrite && canUpdate;
}

function LabsNotice() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 12,
        paddingTop: 12,
        paddingBottom: 12,
        paddingLeft: 14,
        paddingRight: 6,
        borderWidth: 1,
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <View layout={{ paddingTop: 2 }}>
        <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.warningForeground} numberOfLines={0}>
          {m(msg("These are EXPERIMENTAL features."))}
        </Text>
        <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
          {m(msg("Things here can break, change and disappear at any point"))}
        </Text>
      </View>
      <Pressable
        onPress={() => void savePreferences({ labsWarningAccepted: true })}
        layout={{
          width: 40,
          height: 40,
          marginTop: -10,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="xmark" size={14} color={theme.warningForeground} />
      </Pressable>
    </View>
  );
}

function MachineBetaRow(props: {
  readonly environment: SettingsTarget;
  readonly setting: MachineBetaSetting;
  readonly needsSignIn: boolean;
}) {
  const { environment, setting } = props;
  const m = useMessages();
  const writable = useSettingsWritable(environment.environmentId);
  const { managedPolicy: policy, settings } = environment.serverConfig;
  const enabled = settings[setting] === true;
  const denied = isManagedSettingPath(policy, setting)
    ? m(msg`Managed by ${{ organization: policy?.organization }}.`)
    : setting === "guestSharingEnabled" && !enabled
      ? managedCapabilityDenial(policy, "connect", m)
      : undefined;
  return (
    <ToggleRow
      title={environment.label}
      description={denied}
      value={enabled}
      disabled={denied !== undefined || !writable || (!enabled && props.needsSignIn)}
      onChange={(value) => updateSettings(environment.environmentId, { [setting]: value })}
    />
  );
}

function WorkflowRetention({ environment }: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  const { environmentId, label, serverConfig } = environment;
  const writable = useSettingsWritable(environmentId);
  const managed = isManagedSettingPath(serverConfig.managedPolicy, "workflowSkippedRunsKept");
  const kept = serverConfig.settings.workflowSkippedRunsKept;
  const title = m(msg("Skipped runs kept"));
  const edit = async () => {
    const input = await prompt({ title, initialValue: String(kept), confirmText: m(msg("Save")) });
    if (input === undefined) return;
    const value = parseWorkflowSkippedRunsKept(input);
    if (value === null) {
      return alert(
        title,
        m(msg`Enter a whole number from 0 to ${{ max: MAX_WORKFLOW_SKIPPED_RUNS_KEPT }}.`),
      );
    }
    if (value !== kept) updateSettings(environmentId, { workflowSkippedRunsKept: value });
  };
  return (
    <GroupedSection
      title={label}
      footer={m(
        msg("Choose how many skipped runs each workflow keeps. Older skipped runs are deleted."),
      )}
    >
      <GroupedRow
        title={title}
        detail={String(kept)}
        subtitle={
          managed
            ? m(msg`Managed by ${{ organization: serverConfig.managedPolicy?.organization }}.`)
            : undefined
        }
        disabled={managed || !writable}
        onPress={() => void edit()}
      />
      {kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
        <GroupedRow
          title={m(msg("Reset skipped runs kept"))}
          detail={String(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT)}
          disabled={managed || !writable}
          onPress={() =>
            updateSettings(environmentId, {
              workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
            })
          }
        />
      ) : null}
    </GroupedSection>
  );
}

function HiddenSettingsSection() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  if (!hiddenSettingsVisible(preferences)) return null;
  return (
    <GroupedSection
      title={m(hiddenSettingsTitle)}
      footer={m(msg("Collapse short subagent and PR updates once a newer reply arrives."))}
    >
      <ToggleRow
        title={m(msg("Fold background updates"))}
        value={preferences.foldBackgroundUpdates}
        onChange={(foldBackgroundUpdates) => void savePreferences({ foldBackgroundUpdates })}
      />
      {hiddenSettingInUse(preferences) ? null : (
        <ActionRow
          icon="eye.slash"
          title={m(msg("Hide again"))}
          onPress={() => void savePreferences({ hiddenSettingsUnlocked: false })}
        />
      )}
    </GroupedSection>
  );
}
