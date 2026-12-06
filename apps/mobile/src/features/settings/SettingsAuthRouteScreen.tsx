import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cloudAuthMode, oidcSessionStore, useCloudAuth } from "../cloud/cloudAuth";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "gmackonnect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  if (cloudAuthMode === "oidc") return <NathanSettingsAuthRouteScreen />;
  return cloudAuthMode === "clerk" ? <ConfiguredSettingsAuthRouteScreen /> : null;
}

/** Gmacko builds: sign in with id.gmac.io, then manage gmackonnect servers. */
function NathanSettingsAuthRouteScreen() {
  const gt = useGT();
  const { email, isLoaded, isSignedIn } = useCloudAuth();
  const [pending, setPending] = useState(false);
  const store = oidcSessionStore!;

  const signIn = () => {
    setPending(true);
    void store.signIn().then((outcome) => {
      setPending(false);
      if (outcome.status === "failed") {
        Dialog.alert(gt("Could not sign in"), outcome.message);
      }
    });
  };

  if (!isLoaded) return <View collapsable={false} className="flex-1 bg-sheet" />;

  if (!isSignedIn) {
    return (
      <View collapsable={false} className="flex-1 items-center justify-center gap-4 bg-sheet px-6">
        <AppText className="text-center text-base text-foreground-muted">
          {gt(
            "Sign in with your id.gmac.io account to reach your environments through gmackonnect.",
          )}
        </AppText>
        <Button
          label={gt("Sign in with id.gmac.io")}
          tone="primary"
          loading={pending}
          onPress={signIn}
        />
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <View className="flex-row items-center justify-between gap-3 px-4 pt-4">
        <AppText className="flex-1 text-base text-foreground" numberOfLines={1}>
          {email ?? gt("Signed in")}
        </AppText>
        <Button
          label={gt("Sign out")}
          tone="danger"
          size="compact"
          onPress={() =>
            Dialog.confirm({
              title: gt("Sign out of gmackonnect?"),
              message: gt("Environments reached through gmackonnect are removed from this device."),
              confirmText: gt("Sign out"),
              onConfirm: () => void store.signOut(),
            })
          }
        />
      </View>
      <T3ConnectProfilePage />
    </View>
  );
}

function ConfiguredSettingsAuthRouteScreen() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);

  // Clerk reports sign-out only through its auth store (the native profile view
  // and the gmackonnect page can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when Clerk's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {isLoaded ? (
        hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={handleHostBack}
          />
        ) : (
          <AuthView isDismissible={false} onHostBack={handleHostBack} />
        )
      ) : null}
    </View>
  );
}
