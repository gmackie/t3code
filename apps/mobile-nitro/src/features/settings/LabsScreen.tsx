import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type AgentFeedbackMode,
  AuthSettingsWriteScope,
  type EnvironmentId,
  clefRankingSettings,
  isClefAccountId,
  isClefApiToken,
  isManagedSettingPath,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, promptSecrets } from "../../ui/uikit.ts";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled";

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly title: string;
  readonly description: string;
}> = [
  { mode: "off", title: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    title: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    title: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId,
    input: { patch },
  });

function useConnectedEnvironments(): ReadonlyArray<LabsEnvironment> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environments: LabsEnvironment[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
      continue;
    }
    environments.push({
      environmentId,
      label: presentation.entry.target.label,
      config: presentation.serverConfig,
    });
  }
  return environments;
}

/** apps/mobile's Labs page: per-machine betas, each machine's own setting deciding. */
export function LabsScreen() {
  const loaded = useAtomValue(preferencesLoadedAtom);
  const accepted = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  if (!loaded) return null;
  return accepted ? <LabsSettings /> : <LabsWarning />;
}

/** Shown until accepted once, so nobody turns on a Labs feature without knowing it is unfinished. */
function LabsWarning() {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom");
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={36} paddingTop={32} paddingBottom={24} paddingHorizontal={32}>
        <View key="header" layout={{ alignItems: "center", gap: 20 }}>
          <Icon name="flask" size={44} color={theme.warningForeground} />
          <Text
            fontSize={24}
            fontWeight="bold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={0}
          >
            {m(msg("Labs features are not stable"))}
          </Text>
        </View>
        <View key="points" layout={{ gap: 24 }}>
          <LabsWarningPoint
            icon="hammer"
            title={m(msg("Still being built"))}
            body={m(msg("Features here can change or go away in any update."))}
          />
          <LabsWarningPoint
            icon="exclamationmark.triangle"
            title={m(msg("Things can break"))}
            body={m(msg("Some act on your threads and machines, so expect rough edges."))}
          />
          <LabsWarningPoint
            icon="slider.horizontal.3"
            title={m(msg("You stay in control"))}
            body={m(
              msg("Turn on only what you want to try. You can turn any of them off here later."),
            )}
          />
        </View>
      </ScrollPage>
      <View
        layout={{
          paddingTop: 12,
          paddingLeft: 24,
          paddingRight: 24,
          paddingBottom: Math.max(insets.bottom, 18) + 6,
        }}
      >
        <Button
          tone="primary"
          fullWidth
          label={m(msg("I understand"))}
          onPress={() => void savePreferences({ labsWarningAccepted: true })}
        />
      </View>
    </View>
  );
}

function LabsWarningPoint(props: {
  readonly icon: string;
  readonly title: string;
  readonly body: string;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 16 }}>
      <Icon name={props.icon} size={26} color={theme.primaryText} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
          {props.title}
        </Text>
        <Text fontSize={16} color={theme.secondary} numberOfLines={0}>
          {props.body}
        </Text>
      </View>
    </View>
  );
}

function LabsSettings() {
  const m = useMessages();
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const environments = useConnectedEnvironments();
  const threadGroups = environments.filter(
    (entry) => entry.config.environment.capabilities.threadGroups,
  );
  const fastCheckout = environments.filter(
    (entry) => entry.config.environment.capabilities.fastWorktreeCheckout === true,
  );
  const feedback = environments.filter(
    (entry) => entry.config.environment.capabilities.agentFeedback === true,
  );
  return (
    <SettingsPage>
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
      {threadGroups.length === 0 ? null : (
        <GroupedSection
          key="groups"
          title={m(msg`Beta: ${{ feature: m(msg("Thread groups")) }}`)}
          footer={m(
            msg(
              "Keep a machine's related threads together in the thread list, with threads from other projects and machines. Its agents can read and change groups. Turn it on for each machine. Create and edit groups on web or desktop.",
            ),
          )}
        >
          {threadGroups.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="threadGroupsEnabled"
            />
          ))}
        </GroupedSection>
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
      {fastCheckout.length === 0 ? null : (
        <GroupedSection
          key="checkout"
          title={m(msg`Beta: ${{ feature: m(msg("Fast worktree checkout")) }}`)}
          footer={m(
            msg(
              "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
            ),
          )}
        >
          {fastCheckout.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="fastWorktreeCheckout"
            />
          ))}
        </GroupedSection>
      )}
      {environments.length === 0 ? null : (
        <GroupedSection
          key="compaction"
          title={m(msg`Beta: ${{ feature: m(msg("Background compaction")) }}`)}
          footer={m(backgroundCompactionDescription)}
        >
          {environments.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="backgroundCompactionEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {feedback.map((entry) => (
        <AgentFeedbackSection
          key={`feedback:${entry.environmentId}`}
          environment={entry}
          single={feedback.length === 1}
        />
      ))}
      {feedback.length === 0 ? null : (
        <Note key="feedback-note">
          {m(
            msg(
              "Reports go to the T3 team. A report you ask for is shown to you first in a card, with an outline of recent turns. Turn on Include the conversation there to add the messages of the turns the report is about.",
            ),
          )}
        </Note>
      )}
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
    </SettingsPage>
  );
}

function ClefSettings({ environment }: { readonly environment: LabsEnvironment }) {
  const m = useMessages();
  const { environmentId, config, label } = environment;
  const {
    settings,
    managedPolicy,
    environment: { capabilities },
  } = config;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const [saving, setSaving] = useState(false);
  const { saved, fromEnv, supportsSetup, canRank, removePatch } = clefRankingSettings(
    settings,
    capabilities,
  );
  const rankingManaged = isManagedSettingPath(managedPolicy, "clefRankingEnabled");
  const canManage =
    canWrite && canUpdate && !isManagedSettingPath(managedPolicy, "clefCredentials");
  const locked = !canWrite || !canUpdate || saving;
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

function MachineBetaRow(props: {
  readonly environment: LabsEnvironment;
  readonly setting: MachineBetaSetting;
}) {
  const { environment, setting } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const managed = isManagedSettingPath(policy, setting);
  return (
    <ToggleRow
      title={environment.label}
      {...(managed
        ? {
            description: m(msg`Managed by ${{ organization: policy?.organization }}.`),
          }
        : {})}
      value={environment.config.settings[setting] === true}
      disabled={managed || !writable}
      onChange={(value) => updateSettings(environment.environmentId, { [setting]: value })}
    />
  );
}

function AgentFeedbackSection(props: {
  readonly environment: LabsEnvironment;
  readonly single: boolean;
}) {
  const { environment } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const managed = isManagedSettingPath(policy, "agentFeedback");
  const mode = environment.config.settings.agentFeedback.mode;
  return (
    <GroupedSection
      title={
        props.single
          ? m(msg("Beta: Agent feedback"))
          : m(msg`Beta: Agent feedback · ${{ label: environment.label }}`)
      }
      {...(managed
        ? { footer: m(msg`Managed by ${{ organization: policy?.organization }}.`) }
        : {})}
    >
      {AGENT_FEEDBACK_CHOICES.map((choice) => (
        <ChoiceRow
          key={choice.mode}
          title={m(choice.title)}
          description={m(choice.description)}
          selected={mode === choice.mode}
          disabled={managed || !writable}
          onPress={() =>
            updateSettings(environment.environmentId, { agentFeedback: { mode: choice.mode } })
          }
        />
      ))}
    </GroupedSection>
  );
}
