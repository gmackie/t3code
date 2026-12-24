import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { cloudAuthMode, oidcSessionStore, useCloudAuth } from "./cloudAuth";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "gmackonnect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useCloudAuth();
  // Fixed once the account loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn);
  const { onClose } = props;

  // Sign-in and sign-out are reported only through the account store (the native views, id.gmac.io
  // and the gmackonnect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the account store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && isSignedIn !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : cloudAuthMode === "oidc" ? (
        shownSignedIn ? (
          <OidcProfile />
        ) : (
          <OidcSignIn />
        )
      ) : shownSignedIn ? (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      ) : (
        <AuthView isDismissible={false} onHostBack={onClose} />
      )}
    </View>
  );
}

/** Gmacko builds sign in with id.gmac.io in the system browser. */
function OidcSignIn() {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const store = oidcSessionStore!;

  const signIn = () => {
    setPending(true);
    void store.signIn().then((outcome) => {
      setPending(false);
      if (outcome.status === "failed") {
        Dialog.alert(gt`Could not sign in`, outcome.message);
      }
    });
  };

  return (
    <View collapsable={false} className="flex-1 items-center justify-center gap-4 px-6">
      <AppText className="text-center text-base text-foreground-muted">
        {gt`Sign in with your id.gmac.io account to reach your environments through gmackonnect.`}
      </AppText>
      <Button
        label={gt`Sign in with id.gmac.io`}
        tone="primary"
        loading={pending}
        onPress={signIn}
      />
    </View>
  );
}

/** The id.gmac.io account and its gmackonnect servers. */
function OidcProfile() {
  const gt = useGT();
  const { email } = useCloudAuth();
  const store = oidcSessionStore!;

  return (
    <View collapsable={false} className="flex-1">
      <View className="flex-row items-center justify-between gap-3 px-4 pt-4">
        <AppText className="flex-1 text-base text-foreground" numberOfLines={1}>
          {email ?? gt`Signed in`}
        </AppText>
        <Button
          label={gt`Sign out`}
          tone="danger"
          size="compact"
          onPress={() =>
            Dialog.confirm({
              title: gt`Sign out of gmackonnect?`,
              message: gt`Environments reached through gmackonnect are removed from this device.`,
              confirmText: gt`Sign out`,
              onConfirm: () => void store.signOut(),
            })
          }
        />
      </View>
      <T3ConnectProfilePage />
    </View>
  );
}
