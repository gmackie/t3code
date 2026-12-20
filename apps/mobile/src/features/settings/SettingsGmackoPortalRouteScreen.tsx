import {
  GMACKO_PORTAL_NAME,
  GMACKO_SERVER,
  gmackoPortalConnection,
} from "@t3tools/client-runtime/gmacko-portal";
import type { EnvironmentId } from "@t3tools/contracts";
import { allowsSharedGmackoPortal } from "@t3tools/shared/gmackoPortal";
import { useGT } from "gt-react-native";
import { Fragment, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { GmackoPortalAccount } from "./GmackoPortalAccount";
import { GmackoPortalSection } from "./GmackoPortalSection";

export function SettingsGmackoPortalRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const [expanded, setExpanded] = useState<EnvironmentId | null>(null);

  return (
    <SettingsScreen title={GMACKO_PORTAL_NAME}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <GmackoPortalAccount />
        <SettingsSection
          title={gt`Machines`}
          footer={gt`A separate portal on a machine overrides the shared sign-in, even when turned off.`}
        >
          {environments.length === 0 ? <ListRowLayout label={gt`No environments`} /> : null}
          {environments.map(({ environmentId, serverConfig, label, relayManaged, connection }) => {
            const online = connection.phase === "connected" && serverConfig !== null;
            const server = serverConfig?.settings.mcpServers[GMACKO_SERVER];
            const portal = gmackoPortalConnection(server);
            const open = expanded === environmentId && online;
            const shared =
              online && allowsSharedGmackoPortal(serverConfig.settings, serverConfig.managedPolicy);
            return (
              <Fragment key={environmentId}>
                <ListActionRow
                  icon={open ? "chevron.up" : "chevron.down"}
                  label={label}
                  detail={
                    !online
                      ? gt`Offline`
                      : server
                        ? server.enabled
                          ? gt`Separate`
                          : gt`Off`
                        : !relayManaged
                          ? gt`Local`
                          : shared
                            ? "gmackonnect"
                            : gt`Restricted`
                  }
                  description={portal?.origin}
                  disabled={!online}
                  onPress={() => setExpanded(open ? null : environmentId)}
                />
                {open ? (
                  <GmackoPortalSection environmentId={environmentId} config={serverConfig} inline />
                ) : null}
              </Fragment>
            );
          })}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
