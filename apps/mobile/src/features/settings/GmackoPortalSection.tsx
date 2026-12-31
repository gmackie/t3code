import {
  GMACKO_PORTAL_NAME,
  GMACKO_SERVER,
  gmackoPortalConfig,
  gmackoPortalConnection,
  gmackoPortalOrigin,
} from "@t3tools/client-runtime/gmacko-portal";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type McpServerConfig } from "@t3tools/contracts/agentTools";
import { type ServerConfig } from "@t3tools/contracts/server";
import { type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpOAuthSignIn } from "../tools/mcpOAuthSignIn";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { GmackoPortalManager } from "./GmackoPortalManager";
import { GmackoRelease } from "./GmackoRelease";

type Machine = {
  readonly environmentId: EnvironmentId;
  readonly config: Pick<ServerConfig, "settings" | "managedPolicy">;
};

export function GmackoPortalSection({
  environmentId,
  config,
  inline,
}: Machine & { readonly inline?: boolean }) {
  const server = config.settings.mcpServers[GMACKO_SERVER];
  const portal = gmackoPortalConnection(server);
  const rows = (
    <MachinePortal
      key={JSON.stringify([environmentId, portal])}
      environmentId={environmentId}
      config={config}
    />
  );
  return inline ? rows : <SettingsSection title={GMACKO_PORTAL_NAME}>{rows}</SettingsSection>;
}

function MachinePortal({ environmentId, config }: Machine) {
  const gt = useGT();
  const m = useMessages();
  const server = config.settings.mcpServers[GMACKO_SERVER];
  const portal = gmackoPortalConnection(server);
  const portalOnly = config.settings.gmackoPortalOnly;
  const policy = config.managedPolicy;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = useMcpOAuthSignIn(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpOAuthSignOut, { reportFailure: false });
  const locked = isManagedSettingPath(policy, "mcpServers.gmacko");
  const managed = isManagedSettingPath(policy, "gmackoPortalOnly");
  const disabled = !canManage || !canWrite || locked || busy;
  const status = useEnvironmentQuery(
    portal && canRead ? serverEnvironment.mcpOAuthStatus({ environmentId, input: {} }) : null,
  );
  const state = status.successResult?.value[GMACKO_SERVER]?.status;
  const connected = state === "connected";
  const problem = error ?? status.error;
  const conflict = server !== undefined && !portal;

  async function run(action: () => Promise<void>) {
    if (pending.current || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    const live = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (!live || JSON.stringify(live.settings.mcpServers[GMACKO_SERVER]) !== JSON.stringify(server))
      return;
    pending.current = true;
    setBusy(true);
    setError(null);
    await action().finally(() => {
      pending.current = false;
      setBusy(false);
    });
  }

  function persist(patch: ServerSettingsPatch) {
    if (
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope) ||
      (patch.mcpServers ? disabled || conflict : managed)
    )
      return;
    void run(async () => {
      const result = await save({ environmentId, input: { patch } });
      if (result._tag === "Failure") {
        setError(formatEnvironmentQueryError(result.cause, m));
      } else if (patch.mcpServers) {
        setEditing(false);
        status.refresh();
      }
    });
  }

  const update = (next: McpServerConfig | null) =>
    persist({ mcpServers: { [GMACKO_SERVER]: next } });

  function changeAccount() {
    void run(async () => {
      if (connected || (state === "needs-auth" && !portal?.enabled)) {
        const result = await signOut({ environmentId, input: { server: GMACKO_SERVER } });
        if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
      } else if (portal?.enabled && signIn) {
        const result = await signIn(GMACKO_SERVER, null);
        if (result.status === "failed") setError(result.message);
      }
      status.refresh();
    });
  }

  if (!canRead) return <ListRowLayout label={gt`Limited permissions`} />;
  const reason =
    locked && policy
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : !canManage || !canWrite
        ? gt`Limited permissions`
        : undefined;
  const editable = !portal || state === "signed-out";
  return (
    <>
      {problem ? (
        <AppText accessibilityRole="alert" className="px-4 py-2 text-danger-foreground">
          {problem}
        </AppText>
      ) : null}
      {conflict ? (
        <ListRowLayout
          label={gt`A server named gmacko already exists. Choose a different name for that server before adding the portal.`}
        />
      ) : editing && editable ? (
        <PortalEditor
          initial={portal}
          disabled={disabled}
          onSave={update}
          onCancel={() => setEditing(false)}
        />
      ) : portal && server ? (
        <>
          <SettingsSwitchRow
            label={gt`Enable Gmacko Portal MCP`}
            subtitle={reason ?? portal.origin}
            value={portal.enabled}
            disabled={disabled}
            onValueChange={(enabled) => update({ ...server, enabled })}
          />
          <ListActionRow
            icon="cloud"
            label={gt`Open portal`}
            description={reason ? portal.origin : undefined}
            detail={
              !state
                ? gt`Unknown`
                : connected
                  ? gt`Signed in`
                  : state === "needs-auth"
                    ? gt`Reconnect`
                    : gt`Signed out`
            }
            onPress={() => void tryOpenExternalUrl(portal.origin + "/")}
          />
          {status.error || (!state && !status.isPending) ? (
            <ListActionRow icon="arrow.clockwise" label={gt`Retry`} onPress={status.refresh} />
          ) : canManage && (portal.enabled || connected || state === "needs-auth") ? (
            <ListActionRow
              icon="person.crop.circle"
              label={
                connected || !portal.enabled
                  ? gt`Sign out`
                  : state === "needs-auth"
                    ? gt`Reconnect`
                    : gt`Sign in`
              }
              loading={busy || status.isPending}
              disabled={!state || (!connected && !signIn)}
              onPress={changeAccount}
            />
          ) : null}
          {portal.enabled && connected && canManage ? (
            <GmackoPortalManager environmentId={environmentId} endpoint={portal.origin + "/mcp"} />
          ) : null}
          {editable && canManage ? (
            <ListActionRow label={gt`Edit`} disabled={disabled} onPress={() => setEditing(true)} />
          ) : null}
          {canManage ? (
            <ListActionRow
              tone="danger"
              label={gt`Remove`}
              disabled={disabled}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Remove Gmacko Portal MCP?`,
                  message: gt`This removes the separate sign-in. A linked machine will use the shared portal if connected.`,
                  confirmText: gt`Remove`,
                  destructive: true,
                  onConfirm: () => update(null),
                })
              }
            />
          ) : null}
        </>
      ) : (
        <ListActionRow
          icon="plus"
          label={gt`Set up a separate portal`}
          description={reason}
          disabled={disabled}
          onPress={() => setEditing(true)}
        />
      )}
      {canManage && !editing ? (
        <GmackoRelease
          environmentId={environmentId}
          available={!server || (portal?.enabled === true && connected)}
        />
      ) : null}
      {!editing && (!conflict || portalOnly) ? (
        <SettingsSwitchRow
          label={gt`Use only the portal and local T3 tools`}
          value={portalOnly}
          disabled={!canManage || !canWrite || managed || busy}
          subtitle={
            managed && policy
              ? gt`Managed by ${{ organization: policy.organization }}.`
              : portalOnly &&
                  portal &&
                  (!portal.enabled || state === "signed-out" || state === "needs-auth")
                ? gt`Only local T3 tools are available. Connect the portal for cloud tools or turn this off to restore other servers.`
                : gt`Agents use t3code-gmacko, plus Agent browser tabs when it's on. Other servers and credentials stay saved.`
          }
          onValueChange={(gmackoPortalOnly) => persist({ gmackoPortalOnly })}
        />
      ) : null}
    </>
  );
}

function PortalEditor({
  initial,
  disabled,
  onSave,
  onCancel,
}: {
  readonly initial: ReturnType<typeof gmackoPortalConnection>;
  readonly disabled: boolean;
  readonly onSave: (server: McpServerConfig) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [address, setAddress] = useState(initial?.origin ?? "https://mcp.gmac.io");
  const [clientId, setClientId] = useState(initial?.clientId ?? "");
  const [manage, setManage] = useState(initial?.scopes.includes("portal:manage") ?? false);
  const [fleet, setFleet] = useState(initial?.scopes.includes("fleet:read") ?? false);
  const [orchestrate, setOrchestrate] = useState(initial?.scopes.includes("fleet:manage") ?? false);
  const origin = gmackoPortalOrigin(address);
  return (
    <>
      <View className="gap-2 px-4 pt-3">
        <AppText textRole="footnote" className="text-foreground-muted">{gt`Portal URL`}</AppText>
        <TextInput
          accessibilityLabel={gt`Portal URL`}
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          value={address}
          onChangeText={setAddress}
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        />
        {address && !origin ? (
          <AppText accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
            {gt`Enter an HTTPS origin or its /mcp endpoint without credentials or query parameters.`}
          </AppText>
        ) : null}
        <AppText
          textRole="footnote"
          className="text-foreground-muted"
        >{gt`OAuth client ID (optional)`}</AppText>
        <TextInput
          accessibilityLabel={gt`OAuth client ID (optional)`}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          value={clientId}
          onChangeText={setClientId}
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        />
      </View>
      <SettingsSwitchRow
        label={gt`Manage portal connections`}
        value={manage}
        disabled={disabled}
        onValueChange={setManage}
      />
      <SettingsSwitchRow
        label={gt`View environments`}
        value={fleet}
        disabled={disabled}
        onValueChange={(value) => {
          setFleet(value);
          if (!value) setOrchestrate(false);
        }}
      />
      {fleet ? (
        <SettingsSwitchRow
          label={gt`Orchestrate work across environments`}
          value={orchestrate}
          disabled={disabled}
          onValueChange={setOrchestrate}
        />
      ) : null}
      <ListActionRow
        label={initial ? gt`Save` : gt`Add portal`}
        disabled={!origin || disabled}
        onPress={() => {
          if (origin)
            onSave(
              gmackoPortalConfig(
                { origin, clientId, manage, fleet, orchestrate },
                initial?.enabled,
              ),
            );
        }}
      />
      <ListActionRow label={gt`Cancel`} disabled={disabled} onPress={onCancel} />
    </>
  );
}
