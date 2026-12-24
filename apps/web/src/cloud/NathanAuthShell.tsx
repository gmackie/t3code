import { buildConnectClerkAuthorizeUrl, CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import {
  encodeOidcClientState,
  extractOidcErrorMessage,
  oidcIdTokenExpiryMs,
  oidcJwtClaims,
  oidcSignInReturn,
} from "@t3tools/shared/oidcAuth";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { getMessages, msg } from "gt-react";

import { useStableCallback } from "../hooks/useStableCallback";

import {
  activateManagedRelayAuthentication,
  deactivateManagedRelayAuthentication,
} from "./managedRelayAuth";
import { oidcPublicConfig, type OidcPublicConfig } from "./publicConfig";

const VERIFIER_KEY = "t3code.oidc.verifier";
const STATE_KEY = "t3code.oidc.state";
// The signed-in session outlives a desktop restart; the one-shot PKCE values stay per-window.
const SESSION_KEY = "t3code.oidc.session";
const EXCHANGED_KEY = "t3code.oidc.exchanged-code";
const REFRESH_MARGIN_MS = 60_000;

interface StoredOidcSession {
  readonly idToken: string;
  readonly refreshToken: string;
  readonly sub: string;
  readonly expiresAtEpochMs: number;
}

export interface OidcDiagnosticsSnapshot {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly relayUrl: string;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly email: string | null;
  readonly expiresAtEpochMs: number | null;
  readonly hasRefreshToken: boolean;
  readonly lastRefreshAtEpochMs: number | null;
  readonly lastError: string | null;
  readonly forceRefresh: () => Promise<{ readonly ok: boolean; readonly error: string | null }>;
  readonly resetSession: () => void;
  readonly openAuthPrompt: () => void;
}

export interface OidcSessionValue {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly email: string | null;
  readonly loadFailed: boolean;
  readonly lastError: string | null;
  readonly expiresAtEpochMs: number | null;
  readonly hasRefreshToken: boolean;
  readonly lastRefreshAtEpochMs: number | null;
  readonly openAuthPrompt: () => void;
  readonly retrySignIn: () => void;
  readonly signOut: () => void;
  readonly resetSession: () => void;
  readonly forceRefresh: () => Promise<{ readonly ok: boolean; readonly error: string | null }>;
  readonly getToken: () => Promise<string | null>;
}

const OidcSessionContext = createContext<OidcSessionValue | null>(null);

export function useOidcSession(): OidcSessionValue {
  const value = useContext(OidcSessionContext);
  if (!value) {
    throw new Error("Nathan sign-in is not mounted.");
  }
  return value;
}

/** Returns Nathan OIDC diagnostics and recovery controls when mounted, or null otherwise. */
export function useOidcDiagnostics(): OidcDiagnosticsSnapshot | null {
  const value = useContext(OidcSessionContext);
  const config = oidcPublicConfig();
  if (!value || !config) return null;
  return {
    issuer: config.issuer,
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    relayUrl: config.relayUrl,
    isSignedIn: value.isSignedIn,
    userId: value.userId,
    email: value.email,
    expiresAtEpochMs: value.expiresAtEpochMs,
    hasRefreshToken: value.hasRefreshToken,
    lastRefreshAtEpochMs: value.lastRefreshAtEpochMs,
    lastError: value.lastError,
    forceRefresh: value.forceRefresh,
    resetSession: value.resetSession,
    openAuthPrompt: value.openAuthPrompt,
  };
}

let inFlightRefresh: Promise<{
  readonly session: StoredOidcSession | null;
  readonly error: string | null;
}> | null = null;

export default function NathanAuthShell({ children }: { readonly children: ReactNode }) {
  const config = oidcPublicConfig();
  const callback = window.location.pathname === "/oauth/callback";
  const [session, setSession] = useState<StoredOidcSession | null>(() =>
    config && !callback ? readStoredSession() : null,
  );
  const [isLoaded, setIsLoaded] = useState(!callback || config === null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastRefreshAtEpochMs, setLastRefreshAtEpochMs] = useState<number | null>(null);

  const readToken = useStableCallback(
    async (
      force = false,
    ): Promise<{
      readonly token: string | null;
      readonly error: string | null;
    }> => {
      if (!config)
        return { token: null, error: (await getMessages())(msg("OIDC configuration is missing.")) };
      const stored = readStoredSession();
      if (!stored)
        return { token: null, error: (await getMessages())(msg("Not signed in to gmackonnect.")) };
      const now = Date.now();
      if (!force && stored.expiresAtEpochMs - REFRESH_MARGIN_MS > now) {
        return { token: stored.idToken, error: null };
      }
      if (!stored.refreshToken) {
        if (stored.expiresAtEpochMs > now) {
          return { token: stored.idToken, error: null };
        }
        const message = (await getMessages())(
          msg("Session expired and has no refresh token. Sign in again."),
        );
        setLastError(message);
        return { token: null, error: message };
      }
      inFlightRefresh ??= refreshStoredSession(config, stored).finally(() => {
        inFlightRefresh = null;
      });
      const refreshed = await inFlightRefresh;
      if (refreshed.session) {
        setSession(refreshed.session);
        setLastError(null);
        setLastRefreshAtEpochMs(Date.now());
        return { token: refreshed.session.idToken, error: null };
      }
      const errorMessage =
        refreshed.error ?? (await getMessages())(msg("Could not refresh id.gmac.io session."));
      setLastError(errorMessage);
      // Keep serving the current ID token only while it is still valid; never return an expired JWT.
      if (stored.expiresAtEpochMs > Date.now()) {
        return { token: stored.idToken, error: errorMessage };
      }
      return { token: null, error: errorMessage };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a stored Nathan session with the managed relay while this shell is mounted.
  useEffect(() => {
    if (!config || !session || callback) return;
    activateManagedRelayAuthentication(session.sub, () => readToken(false).then((r) => r.token));
  }, [callback, config, readToken, session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exchanges the Nathan authorization code and registers the relay session.
  useEffect(() => {
    if (!config || !callback) return;
    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    if (code && sessionStorage.getItem(EXCHANGED_KEY) === code) {
      const stored = readStoredSession();
      if (stored) {
        activateManagedRelayAuthentication(stored.sub, () => readToken(false).then((r) => r.token));
        window.location.replace("/");
      }
      return;
    }
    if (code) sessionStorage.setItem(EXCHANGED_KEY, code);
    void completeOidcCallback(config, url).then(async (result) => {
      if (!result.session) {
        if (code) sessionStorage.removeItem(EXCHANGED_KEY);
        setLastError(result.error ?? (await getMessages())(msg("Sign-in callback failed.")));
        setLoadFailed(true);
        setIsLoaded(true);
        return;
      }
      writeStoredSession(result.session);
      setSession(result.session);
      setLastError(null);
      setLastRefreshAtEpochMs(Date.now());
      activateManagedRelayAuthentication(result.session.sub, () =>
        readToken(false).then((r) => r.token),
      );
      window.location.replace("/");
    });
  }, [callback, config, readToken]);

  const openAuthPrompt = () => {
    if (!config) return;
    setLastError(null);
    void startOidcSignIn(config).then(
      async (callbackUrl) => {
        // Desktop: the main process received the code; finish here, where the verifier lives.
        if (!callbackUrl) return;
        const result = await completeOidcCallback(config, new URL(callbackUrl));
        if (!result.session) {
          setLastError(
            result.error ??
              (await getMessages())(msg("Could not exchange sign-in code with id.gmac.io.")),
          );
          setLoadFailed(true);
          return;
        }
        writeStoredSession(result.session);
        setLoadFailed(false);
        setLastError(null);
        setLastRefreshAtEpochMs(Date.now());
        setSession(result.session);
      },
      async (error: unknown) => {
        setLastError(
          error instanceof Error
            ? error.message
            : (await getMessages())(msg("Sign-in did not complete.")),
        );
        setLoadFailed(true);
      },
    );
  };
  const signOut = () => {
    clearOidcStorage();
    deactivateManagedRelayAuthentication();
    setSession(null);
    setLoadFailed(false);
    setLastError(null);
    setLastRefreshAtEpochMs(null);
  };
  const forceRefresh = async () => {
    const result = await readToken(true);
    return { ok: result.token !== null && result.error === null, error: result.error };
  };
  const email = session ? (oidcJwtClaims(session.idToken)?.email ?? null) : null;
  const value: OidcSessionValue = {
    isLoaded,
    isSignedIn: session !== null,
    userId: session?.sub ?? null,
    email,
    loadFailed,
    lastError,
    expiresAtEpochMs: session?.expiresAtEpochMs ?? null,
    hasRefreshToken: Boolean(session?.refreshToken),
    lastRefreshAtEpochMs,
    openAuthPrompt,
    retrySignIn: openAuthPrompt,
    signOut,
    resetSession: signOut,
    forceRefresh,
    getToken: () => readToken(false).then((result) => result.token),
  };
  return <OidcSessionContext.Provider value={value}>{children}</OidcSessionContext.Provider>;
}

/**
 * Starts a PKCE sign-in. On the web the page navigates away and comes back through
 * `/oauth/callback`. On desktop the browser opens instead and this resolves with the
 * callback URL the main process received; null when the page navigated.
 */
async function startOidcSignIn(config: OidcPublicConfig): Promise<string | null> {
  const verifier = base64UrlBytes(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = base64UrlBytes(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlBytes(new Uint8Array(digest));
  const receiveOnDesktop = window.desktopBridge?.receiveConnectAuthCallback;
  const target = oidcSignInReturn(window.location.origin, receiveOnDesktop !== undefined);
  const state = encodeOidcClientState({
    nonce,
    ...(target.kind === "none" ? {} : { to: target.to }),
  });
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);
  const authorizeUrl = buildConnectClerkAuthorizeUrl({
    authorizationEndpoint: oidcEndpoint(config.issuer, "oauth2/authorize"),
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    scopes: CONNECT_OAUTH_SCOPES,
    state,
    challenge,
  });
  if (target.kind === "desktop-loopback" && receiveOnDesktop) {
    return receiveOnDesktop(authorizeUrl);
  }
  window.location.assign(authorizeUrl);
  return null;
}

async function completeOidcCallback(
  config: OidcPublicConfig,
  url: URL,
): Promise<{ readonly session: StoredOidcSession | null; readonly error: string | null }> {
  const providerError = url.searchParams.get("error");
  if (providerError) {
    const description = url.searchParams.get("error_description");
    return {
      session: null,
      error: description ? `${providerError}: ${description}` : providerError,
    };
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  if (!code || !state || !expectedState || state !== expectedState || !verifier) {
    return {
      session: null,
      error: (await getMessages())(
        msg("Sign-in state or PKCE verifier did not match. Start sign-in again."),
      ),
    };
  }
  try {
    const response = await fetch(oidcEndpoint(config.issuer, "oauth2/token"), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        code_verifier: verifier,
      }),
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      return {
        session: null,
        error: extractOidcErrorMessage(
          response.status,
          bodyText,
          (await getMessages())(msg("id.gmac.io token exchange failed")),
        ),
      };
    }
    const stored = sessionFromTokenResponse(await response.json(), null, Date.now());
    sessionStorage.removeItem(VERIFIER_KEY);
    sessionStorage.removeItem(STATE_KEY);
    if (!stored) {
      return {
        session: null,
        error: (await getMessages())(msg("id.gmac.io returned no usable ID token.")),
      };
    }
    return { session: stored, error: null };
  } catch (error) {
    return {
      session: null,
      error:
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Network error contacting id.gmac.io.")),
    };
  }
}

async function refreshStoredSession(
  config: OidcPublicConfig,
  stored: StoredOidcSession,
): Promise<{ readonly session: StoredOidcSession | null; readonly error: string | null }> {
  try {
    const response = await fetch(oidcEndpoint(config.issuer, "oauth2/token"), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refreshToken,
        client_id: config.clientId,
      }),
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      return {
        session: null,
        error: extractOidcErrorMessage(
          response.status,
          bodyText,
          (await getMessages())(msg("id.gmac.io token refresh failed")),
        ),
      };
    }
    const refreshed = sessionFromTokenResponse(await response.json(), stored, Date.now());
    if (!refreshed) {
      return {
        session: null,
        error: (await getMessages())(
          msg("id.gmac.io refresh did not return a fresh ID token. Sign in again."),
        ),
      };
    }
    writeStoredSession(refreshed);
    return { session: refreshed, error: null };
  } catch (error) {
    return {
      session: null,
      error:
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Network error refreshing id.gmac.io session.")),
    };
  }
}

function sessionFromTokenResponse(
  body: unknown,
  previous: StoredOidcSession | null,
  nowMs: number,
): StoredOidcSession | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as {
    id_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  const freshIdToken =
    typeof record.id_token === "string" && record.id_token.length > 0 ? record.id_token : null;
  const idToken = freshIdToken ?? previous?.idToken;
  if (!idToken) return null;
  const claims = oidcJwtClaims(idToken);
  const sub = claims?.sub;
  if (!sub) return null;
  const refreshToken =
    typeof record.refresh_token === "string"
      ? record.refresh_token
      : (previous?.refreshToken ?? "");
  // Never extend an old ID token's lifetime if the refresh omitted a new id_token.
  const expiresAtEpochMs =
    freshIdToken !== null
      ? oidcIdTokenExpiryMs(idToken, record.expires_in, nowMs)
      : Math.min(
          previous?.expiresAtEpochMs ?? nowMs,
          oidcIdTokenExpiryMs(idToken, record.expires_in, nowMs),
        );
  if (freshIdToken === null && expiresAtEpochMs <= nowMs) {
    return null;
  }
  return { idToken, refreshToken, sub, expiresAtEpochMs };
}

function readStoredSession(): StoredOidcSession | null {
  const raw = localStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const session = parsed as Partial<StoredOidcSession>;
    if (!session.idToken || !session.sub || typeof session.expiresAtEpochMs !== "number")
      return null;
    const jwtExpMs = oidcJwtClaims(session.idToken)?.exp;
    const effectiveExpiry =
      jwtExpMs !== undefined
        ? Math.min(session.expiresAtEpochMs, jwtExpMs * 1_000)
        : session.expiresAtEpochMs;
    return {
      idToken: session.idToken,
      refreshToken: session.refreshToken ?? "",
      sub: session.sub,
      expiresAtEpochMs: effectiveExpiry,
    };
  } catch {
    return null;
  }
}

function writeStoredSession(session: StoredOidcSession): void {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearOidcStorage(): void {
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  localStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(EXCHANGED_KEY);
}

function oidcEndpoint(issuer: string, path: string): string {
  const base = issuer.endsWith("/") ? issuer : `${issuer}/`;
  return new URL(path, base).toString();
}

function base64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
