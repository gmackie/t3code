import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  clefRankingSettings,
  isClefAccountId,
  isClefApiToken,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionFormField } from "../connection/ConnectionFormField";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function ClefRankingSection() {
  const { selectedTargets } = useSettingsEnvironmentFilter();
  if (!selectedTargets.length) return null;
  return (
    <View className="gap-3">
      {selectedTargets.map((environment) => (
        <ClefSettings key={environment.environmentId} environment={environment} />
      ))}
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Ranking sends the latest exchange and up to five suggestions to Cloudflare. Only the top
          suggestion appears. Claude makes an extra request. Workers AI charges may apply.
        </T>
      </Text>
    </View>
  );
}

function ClefSettings({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const { environmentId, serverConfig, label } = environment;
  const {
    settings,
    managedPolicy,
    environment: { capabilities },
  } = serverConfig;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<{ accountId: string; apiToken: string } | null>(null);
  const { saved, fromEnv, supportsSetup, canRank, removePatch } = clefRankingSettings(
    settings,
    capabilities,
  );
  const rankingManaged = isManagedSettingPath(managedPolicy, "clefRankingEnabled");
  const canManage =
    canWrite && canUpdate && !isManagedSettingPath(managedPolicy, "clefCredentials");
  const locked = !canWrite || !canUpdate || saving;
  const credentialsLocked = !supportsSetup || !canManage || saving;
  const validAccount = isClefAccountId(draft?.accountId.trim() ?? "");
  const validToken = isClefApiToken(draft?.apiToken.trim() ?? "");

  const save = async (patch: ServerSettingsPatch) => {
    if (locked || (patch.clefCredentials && credentialsLocked)) return;
    setSaving(true);
    const result = await update({ environmentId, input: { patch } });
    setSaving(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Could not save settings`,
        gt`Check the environment connection and your settings permissions.`,
      );
      return;
    }
    if (patch.clefCredentials) setDraft(null);
  };
  const submit = (value: string) => {
    if (!draft || !validAccount || !isClefApiToken(value.trim())) return;
    void save({ clefCredentials: { accountId: draft.accountId.trim(), apiToken: value.trim() } });
  };
  const remove = () =>
    Dialog.confirm({
      title: gt`Remove Workers AI credentials from ${{ environment: label }}?`,
      message: fromEnv
        ? gt`Ranking will use the server’s environment variables.`
        : gt`This turns off ranking for everyone on this server.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void save(removePatch),
    });
  return (
    <SettingsSection title={gt`Prompt suggestions · ${{ environment: label }}`}>
      <SettingsSwitchRow
        label={gt`Suggest next prompt`}
        value={settings.promptSuggestionsEnabled}
        disabled={locked || isManagedSettingPath(managedPolicy, "promptSuggestionsEnabled")}
        onValueChange={(value) => void save({ promptSuggestionsEnabled: value })}
      />
      <SettingsSwitchRow
        label={gt`Rank suggestions with Clef 2`}
        value={settings.clefRankingEnabled}
        disabled={locked || rankingManaged || (!settings.clefRankingEnabled && !canRank)}
        onValueChange={(value) => void save({ clefRankingEnabled: value })}
      />
      {draft ? (
        <View className="gap-3 p-4">
          <Text className="text-sm text-foreground-muted">
            <T>Use a Cloudflare API token with Workers AI access for this account.</T>
          </Text>
          <ConnectionFormField
            label={gt`Cloudflare account ID`}
            placeholder={gt`32 hexadecimal characters`}
            value={draft.accountId}
            autoCorrect={false}
            autoCapitalize="none"
            editable={!credentialsLocked}
            onChangeText={(accountId) => setDraft({ accountId, apiToken: "" })}
          />
          <SecretTextInput
            accessibilityLabel={gt`Cloudflare API token`}
            placeholder={saved ? gt`New API token` : gt`Cloudflare API token`}
            value={draft.apiToken}
            editable={!credentialsLocked}
            onChangeText={(apiToken) => setDraft({ ...draft, apiToken })}
            onSubmitEditing={submit}
          />
          {draft.accountId && !validAccount ? (
            <Text className="text-sm text-danger-foreground">
              <T>Enter a 32-character hexadecimal account ID.</T>
            </Text>
          ) : draft.apiToken && !validToken ? (
            <Text className="text-sm text-danger-foreground">
              <T>Enter a valid API token.</T>
            </Text>
          ) : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            {saved ? (
              <Button
                size="compact"
                tone="danger"
                label={gt`Remove`}
                disabled={
                  credentialsLocked ||
                  (rankingManaged && removePatch.clefRankingEnabled !== undefined)
                }
                onPress={remove}
              />
            ) : null}
            <Button
              size="compact"
              tone="text"
              label={gt`Cancel`}
              disabled={saving}
              onPress={() => setDraft(null)}
            />
            <Button
              size="compact"
              tone="primary"
              label={saved ? gt`Replace` : gt`Save`}
              disabled={credentialsLocked || !validAccount || !validToken}
              loading={saving}
              onPress={() => submit(draft.apiToken)}
            />
          </View>
        </View>
      ) : (
        <ListActionRow
          icon="cloud"
          label={saved || fromEnv ? gt`Manage Workers AI` : gt`Set up Workers AI`}
          description={
            !supportsSetup
              ? gt`Update this server to configure Workers AI here.`
              : !canManage
                ? gt`Ask a server administrator to manage these credentials.`
                : saved
                  ? gt`API token saved`
                  : fromEnv
                    ? gt`Using server environment variables`
                    : gt`Add your Cloudflare account ID and API token.`
          }
          disabled={credentialsLocked}
          onPress={() => setDraft({ accountId: settings.clefCredentials.accountId, apiToken: "" })}
        />
      )}
    </SettingsSection>
  );
}
