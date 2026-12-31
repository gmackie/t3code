import { Platform } from "react-native";
import { useNavigation } from "@react-navigation/native";
import {
  GMACKO_PORTAL_NAME,
  GMACKO_SERVER,
  gmackoPortalConnection,
} from "@t3tools/client-runtime/gmacko-portal";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { allowsSharedGmackoPortal } from "@t3tools/shared/gmackoPortal";
import { useGT } from "gt-react-native";
import { Fragment, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { useCloudAuth } from "../cloud/cloudAuth";
import { useManagedRelayEnvironments } from "../cloud/managedRelayState";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { GmackoPortalAccount } from "./GmackoPortalAccount";
import { GmackoPortalSection } from "./GmackoPortalSection";
import { OfflineRelease } from "./GmackoRelease";

export function SettingsGmackoPortalRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environments, presentationById } = useEnvironments();
  const { isSignedIn, userId } = useCloudAuth();
  const account = useManagedRelayEnvironments();
  const signedIn = isSignedIn && userId !== null && userId === account.accountId;
  const available = signedIn
    ? (account.data ?? []).filter(({ environmentId }) => !presentationById.has(environmentId))
    : [];
  const [expanded, setExpanded] = useState<EnvironmentId | null>(null);

  return (
    <SettingsScreen
      title={GMACKO_PORTAL_NAME}
      refresh={
        signedIn
          ? {
              accessibilityLabel: gt`Refresh cloud environments`,
              disabled: account.isPending,
              onPress: account.refresh,
            }
          : undefined
      }
    >
      <ScreenScrollView
        alwaysBounceVertical
        refreshControl={
          signedIn ? (
            <RefreshControl
              refreshing={account.isPending && account.data !== null}
              onRefresh={account.refresh}
            />
          ) : undefined
        }
        className="flex-1"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Machines`}
          footer={gt`A separate portal on a machine overrides the shared sign-in, even when turned off.`}
        >
          {environments.length === 0 && available.length === 0 && !(signedIn && account.error) ? (
            <ListRowLayout
              label={signedIn && account.isPending ? gt`Loading environments` : gt`No environments`}
            />
          ) : null}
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
                ) : !online && expanded === environmentId ? (
                  <OfflineRelease environmentId={environmentId} inline />
                ) : null}
              </Fragment>
            );
          })}
          {available.map(({ environmentId, label }) => (
            <ListActionRow
              key={environmentId}
              icon="cloud"
              label={label}
              detail={gt`Not connected`}
              description={gt`Manage environments`}
              onPress={() => navigation.navigate("SettingsEnvironments")}
            />
          ))}
          {signedIn && account.error ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Could not load ${{ product: "gmackonnect" }} environments`}
              detail={gt`Try again`}
              loading={account.isPending}
              onPress={account.refresh}
            />
          ) : null}
        </SettingsSection>
        <GmackoPortalAccount />
      </ScreenScrollView>
    </SettingsScreen>
  );
}
