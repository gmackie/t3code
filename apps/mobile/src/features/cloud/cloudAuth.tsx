import { ClerkProvider, getClerkInstance, useAuth, useUser } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import type { ReactNode } from "react";

import {
  clerkSignInSource,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { createOidcSessionStore, sessionEmail, useOidcSnapshot } from "./oidcSession";
import {
  resolveCloudPublicConfig,
  resolveOidcPublicConfig,
  resolveRelayClerkTokenOptions,
} from "./publicConfig";

/**
 * The account behind gmackonnect, decided at build time: gmacko builds sign in
 * with Nathan (id.gmac.io), upstream-shaped builds with Clerk, and builds
 * without relay config have no account at all.
 */
const cloudConfig = resolveCloudPublicConfig();
const oidcConfig = resolveOidcPublicConfig(cloudConfig);
const clerkPublishableKey =
  !oidcConfig && cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

export const cloudAuthMode: "oidc" | "clerk" | null = oidcConfig
  ? "oidc"
  : clerkPublishableKey
    ? "clerk"
    : null;

/** The Nathan session store; null unless this build signs in with id.gmac.io. */
export const oidcSessionStore = oidcConfig ? createOidcSessionStore(oidcConfig) : null;

if (oidcSessionStore) {
  cloudAccountService.attach(oidcSessionStore);
} else if (clerkPublishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(
    clerkSignInSource(
      getClerkInstance({
        publishableKey: clerkPublishableKey,
        __experimental_resourceCache: resourceCache,
      }),
    ),
  );
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!clerkPublishableKey) {
    return props.children;
  }
  return (
    <ClerkProvider
      publishableKey={clerkPublishableKey}
      tokenCache={tokenCache}
      __experimental_resourceCache={resourceCache}
    >
      {props.children}
    </ClerkProvider>
  );
}

export interface CloudAuthState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  /** Email for account rows, when the provider shares one. */
  readonly email: string | null;
  /** A token the relay accepts for this account. */
  readonly getToken: () => Promise<string | null>;
}

const signedOutToken = () => Promise.resolve(null);

function useClerkCloudAuth(): CloudAuthState {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const signedIn = isSignedIn === true;
  return {
    isLoaded,
    isSignedIn: signedIn,
    userId: userId ?? null,
    email: user?.primaryEmailAddress?.emailAddress ?? null,
    getToken: signedIn ? () => getToken(resolveRelayClerkTokenOptions()) : signedOutToken,
  };
}

function useOidcCloudAuth(): CloudAuthState {
  // oidcSessionStore exists whenever this hook is selected.
  const store = oidcSessionStore!;
  const { isLoaded, session } = useOidcSnapshot(store);
  return {
    isLoaded,
    isSignedIn: session !== null,
    userId: session?.sub ?? null,
    email: session ? sessionEmail(session) : null,
    getToken: session ? store.readRelayToken : signedOutToken,
  };
}

const NO_CLOUD_AUTH: CloudAuthState = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  email: null,
  getToken: signedOutToken,
};

function noCloudAuth(): CloudAuthState {
  return NO_CLOUD_AUTH;
}

/** Sign-in state for the build's account provider. The provider never changes at runtime. */
export const useCloudAuth: () => CloudAuthState =
  cloudAuthMode === "oidc"
    ? useOidcCloudAuth
    : cloudAuthMode === "clerk"
      ? useClerkCloudAuth
      : noCloudAuth;
