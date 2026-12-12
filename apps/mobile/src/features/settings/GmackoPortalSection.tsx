import { GMACKO_PORTAL_NAME, GMACKO_SERVER } from "@t3tools/client-runtime/gmacko-portal";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpOAuthSignIn } from "../tools/mcpOAuthSignIn";
import { SettingsSection } from "./components/SettingsSection";

export function GmackoPortalSection({
  environmentId,
  origin,
  enabled,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly origin: string;
  readonly enabled: boolean;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = useMcpOAuthSignIn(environmentId);
  const signOut = useAtomCommand(serverEnvironment.mcpOAuthSignOut, { reportFailure: false });
  const status = useEnvironmentQuery(
    serverEnvironment.mcpOAuthStatus({ environmentId, input: {} }),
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
      <ListActionRow
        icon="cloud"
        label={gt`Open portal`}
        description={origin}
        detail={!enabled ? gt`Off` : !state ? "" : connected ? gt`Signed in` : gt`Signed out`}
        onPress={() => void tryOpenExternalUrl(origin + "/")}
      />
      {canManage && (enabled || connected) ? (
        <ListActionRow
          icon="person.crop.circle"
          label={connected ? gt`Sign out` : state === "needs-auth" ? gt`Reconnect` : gt`Sign in`}
          loading={busy}
          disabled={status.isPending || (!connected && !signIn)}
          onPress={() => void changeAccount()}
        />
      ) : null}
    </SettingsSection>
  );
}
