import { GMACKO_PORTAL_NAME, GMACKO_SERVER } from "@t3tools/client-runtime/gmacko-portal";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpOAuthSignIn } from "../tools/mcpOAuthSignIn";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function GmackoPortalSection({
  environmentId,
  origin,
  enabled,
  canManage,
  portalOnly,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly origin: string | undefined;
  readonly portalOnly: boolean;
  readonly policy: ManagedPolicySummary | undefined;
  readonly enabled: boolean;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = useMcpOAuthSignIn(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const managed = isManagedSettingPath(policy, "gmackoPortalOnly");
  const disabled = !canManage || !canWrite || managed || busy;
  const setPortalOnly = async (gmackoPortalOnly: boolean) => {
    if (disabled) return;
    setBusy(true);
    setError(null);
    try {
      const result = await save({ environmentId, input: { patch: { gmackoPortalOnly } } });
      if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    } finally {
      setBusy(false);
    }
  };
  const signOut = useAtomCommand(serverEnvironment.mcpOAuthSignOut, { reportFailure: false });
  const status = useEnvironmentQuery(
    origin ? serverEnvironment.mcpOAuthStatus({ environmentId, input: {} }) : null,
  );
  const state = status.data?.[GMACKO_SERVER]?.status;
  const connected = state === "connected";
  const problem = error ?? status.error;
  const changeAccount = async () => {
    setBusy(true);
    setError(null);
    try {
      if (connected) {
        const result = await signOut({ environmentId, input: { server: GMACKO_SERVER } });
        if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
      } else if (enabled && signIn) {
        const result = await signIn(GMACKO_SERVER, null);
        if (result.status === "failed") setError(result.message);
      }
      status.refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection title={GMACKO_PORTAL_NAME} {...(problem ? { footer: problem } : {})}>
      {origin ? (
        <ListActionRow
          icon="cloud"
          label={gt`Open portal`}
          description={origin}
          detail={!enabled ? gt`Off` : !state ? "" : connected ? gt`Signed in` : gt`Signed out`}
          onPress={() => void tryOpenExternalUrl(origin + "/")}
        />
      ) : null}
      {origin && canManage && (enabled || connected) ? (
        <ListActionRow
          icon="person.crop.circle"
          label={connected ? gt`Sign out` : state === "needs-auth" ? gt`Reconnect` : gt`Sign in`}
          loading={busy}
          disabled={status.isPending || (!connected && !signIn)}
          onPress={() => void changeAccount()}
        />
      ) : null}
      <SettingsSwitchRow
        label={gt`Use only the portal and local T3 tools`}
        value={portalOnly}
        disabled={disabled}
        subtitle={
          managed && policy
            ? gt`Managed by ${{ organization: policy.organization }}.`
            : portalOnly && (!enabled || state === "signed-out" || state === "needs-auth")
              ? gt`Only local T3 tools are available. Connect the portal for cloud tools or turn this off to restore other servers.`
              : gt`Agents use one MCP server, t3code-gmacko. Other servers and credentials stay saved.`
        }
        onValueChange={(value) => void setPortalOnly(value)}
      />
    </SettingsSection>
  );
}
