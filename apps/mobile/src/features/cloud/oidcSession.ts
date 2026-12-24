import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import {
  encodeOidcClientState,
  extractOidcErrorMessage,
  oidcIdTokenExpiryMs,
  oidcJwtClaims,
} from "@t3tools/shared/oidcAuth";
import type { CloudAccountSource } from "@t3tools/client-runtime/relay";
import Constants from "expo-constants";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { getMessages, msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import type { OidcPublicConfig } from "./publicConfig";

/**
 * Nathan (id.gmac.io) sign-in for gmacko builds. The client's redirect is the
 * relay callback, which forwards the code to the `to` target in the OIDC state:
 * this app's `<scheme>://callback`, so the auth session returns to the app.
 */

export interface OidcSession {
  readonly idToken: string;
  readonly refreshToken: string;
  readonly sub: string;
  readonly expiresAtEpochMs: number;
}

export type OidcSignInOutcome =
  | { readonly status: "signed-in" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly message: string };

const SESSION_KEY = "t3code.oidc.session";
const REFRESH_MARGIN_MS = 60_000;

export function oidcEndpoint(issuer: string, path: string): string {
  const base = issuer.endsWith("/") ? issuer : `${issuer}/`;
  return new URL(path, base).toString();
}

export function base64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function jwtSubject(token: string): string | null {
  return oidcJwtClaims(token)?.sub ?? null;
}

/** The account's email from its ID token, for labels. */
export function sessionEmail(session: OidcSession): string | null {
  return oidcJwtClaims(session.idToken)?.email ?? null;
}

export function buildAuthorizeUrl(input: {
  readonly config: OidcPublicConfig;
  readonly state: string;
  readonly challenge: string;
}): string {
  const url = new URL(oidcEndpoint(input.config.issuer, "oauth2/authorize"));
  url.searchParams.set("client_id", input.config.clientId);
  url.searchParams.set("redirect_uri", input.config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", CONNECT_OAUTH_SCOPES.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Reads `code` and `state` from the app-scheme URL the relay forwarded to. */
export function parseCallbackUrl(
  value: string,
): { readonly code: string; readonly state: string } | { readonly error: string } | null {
  const queryStart = value.indexOf("?");
  if (queryStart === -1) return null;
  const query = value.slice(queryStart + 1).split("#")[0] ?? "";
  const params = new Map<string, string>();
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const separator = pair.indexOf("=");
    const key = separator === -1 ? pair : pair.slice(0, separator);
    const raw = separator === -1 ? "" : pair.slice(separator + 1);
    try {
      params.set(decodeURIComponent(key), decodeURIComponent(raw.replaceAll("+", " ")));
    } catch {
      return null;
    }
  }
  const error = params.get("error");
  if (error) return { error: params.get("error_description") ?? error };
  const code = params.get("code");
  const state = params.get("state");
  return code && state ? { code, state } : null;
}

export function sessionFromTokenResponse(
  body: unknown,
  previous: OidcSession | null,
  now: number,
): OidcSession | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as { id_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  const freshIdToken =
    typeof record.id_token === "string" && record.id_token.length > 0 ? record.id_token : null;
  const idToken = freshIdToken ?? previous?.idToken;
  if (!idToken) return null;
  const sub = jwtSubject(idToken);
  if (!sub) return null;
  const refreshToken =
    typeof record.refresh_token === "string"
      ? record.refresh_token
      : (previous?.refreshToken ?? "");
  const expiresAtEpochMs =
    freshIdToken !== null
      ? oidcIdTokenExpiryMs(idToken, record.expires_in, now)
      : Math.min(
          previous?.expiresAtEpochMs ?? now,
          oidcIdTokenExpiryMs(idToken, record.expires_in, now),
        );
  if (freshIdToken === null && expiresAtEpochMs <= now) {
    return null;
  }
  return { idToken, refreshToken, sub, expiresAtEpochMs };
}

function decodeStoredSession(raw: string | null): OidcSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OidcSession> | null;
    if (!parsed?.idToken || !parsed.sub || typeof parsed.expiresAtEpochMs !== "number") {
      return null;
    }
    const jwtExp = oidcJwtClaims(parsed.idToken)?.exp;
    const effectiveExpiry =
      jwtExp !== undefined
        ? Math.min(parsed.expiresAtEpochMs, jwtExp * 1_000)
        : parsed.expiresAtEpochMs;
    return {
      idToken: parsed.idToken,
      refreshToken: parsed.refreshToken ?? "",
      sub: parsed.sub,
      expiresAtEpochMs: effectiveExpiry,
    };
  } catch {
    return null;
  }
}

async function postToken(
  config: OidcPublicConfig,
  params: Record<string, string>,
): Promise<unknown> {
  const response = await fetch(oidcEndpoint(config.issuer, "oauth2/token"), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ ...params, client_id: config.clientId }).toString(),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(
      extractOidcErrorMessage(response.status, bodyText, "id.gmac.io token request failed"),
    );
  }
  return response.json();
}

interface Snapshot {
  readonly isLoaded: boolean;
  readonly session: OidcSession | null;
  readonly lastError: string | null;
  readonly lastRefreshAtEpochMs: number | null;
}

type AccountListener = Parameters<CloudAccountSource["addListener"]>[0];

/** The signed-in Nathan account, persisted in the keychain. */
export function createOidcSessionStore(config: OidcPublicConfig) {
  let snapshot: Snapshot = {
    isLoaded: false,
    session: null,
    lastError: null,
    lastRefreshAtEpochMs: null,
  };
  const viewListeners = new Set<() => void>();
  const accountListeners = new Set<AccountListener>();
  let refreshing: Promise<{ readonly token: string | null; readonly error: string | null }> | null =
    null;

  const emitAccount = (listener: AccountListener) =>
    // The service waits for a confirmed client before acting on a sign-out.
    listener({
      client: { id: "nathan" },
      user: snapshot.session ? { id: snapshot.session.sub } : null,
    });

  const notifyViews = () => {
    for (const listener of viewListeners) listener();
  };

  const publish = (
    session: OidcSession | null,
    meta?: { readonly lastError?: string | null; readonly lastRefreshAtEpochMs?: number | null },
  ) => {
    snapshot = {
      isLoaded: true,
      session,
      lastError: meta?.lastError !== undefined ? meta.lastError : snapshot.lastError,
      lastRefreshAtEpochMs:
        meta?.lastRefreshAtEpochMs !== undefined
          ? meta.lastRefreshAtEpochMs
          : snapshot.lastRefreshAtEpochMs,
    };
    notifyViews();
    for (const listener of accountListeners) emitAccount(listener);
  };

  const updateMeta = (meta: {
    readonly lastError?: string | null;
    readonly lastRefreshAtEpochMs?: number | null;
    readonly session?: OidcSession | null;
  }) => {
    snapshot = {
      ...snapshot,
      ...(meta.session !== undefined ? { session: meta.session } : {}),
      ...(meta.lastError !== undefined ? { lastError: meta.lastError } : {}),
      ...(meta.lastRefreshAtEpochMs !== undefined
        ? { lastRefreshAtEpochMs: meta.lastRefreshAtEpochMs }
        : {}),
    };
    notifyViews();
  };

  const persist = async (session: OidcSession | null) => {
    if (session) await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
    else await SecureStore.deleteItemAsync(SESSION_KEY);
  };

  void SecureStore.getItemAsync(SESSION_KEY).then(
    (raw) => publish(decodeStoredSession(raw), { lastError: null }),
    () => publish(null, { lastError: "Could not read saved gmackonnect session from keychain." }),
  );

  const refresh = async (
    stored: OidcSession,
  ): Promise<{ readonly token: string | null; readonly error: string | null }> => {
    if (!stored.refreshToken) {
      if (stored.expiresAtEpochMs > Date.now()) {
        return { token: stored.idToken, error: null };
      }
      const error = "Session expired and has no refresh token. Sign in again.";
      updateMeta({ lastError: error });
      return { token: null, error };
    }
    try {
      const body = await postToken(config, {
        grant_type: "refresh_token",
        refresh_token: stored.refreshToken,
      });
      const refreshed = sessionFromTokenResponse(body, stored, Date.now());
      if (!refreshed || refreshed.sub !== stored.sub) {
        const error = "id.gmac.io refresh did not return a fresh ID token. Sign in again.";
        updateMeta({ lastError: error });
        return { token: stored.expiresAtEpochMs > Date.now() ? stored.idToken : null, error };
      }
      await persist(refreshed);
      if (snapshot.session?.sub === refreshed.sub) {
        updateMeta({
          session: refreshed,
          lastError: null,
          lastRefreshAtEpochMs: Date.now(),
        });
      }
      return { token: refreshed.idToken, error: null };
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Token refresh failed.";
      updateMeta({ lastError: error });
      return {
        token: stored.expiresAtEpochMs > Date.now() ? stored.idToken : null,
        error,
      };
    }
  };

  const readToken = async (
    force = false,
  ): Promise<{ readonly token: string | null; readonly error: string | null }> => {
    const stored = snapshot.session;
    if (!stored)
      return { token: null, error: (await getMessages())(msg("Not signed in to gmackonnect.")) };
    if (!force && stored.expiresAtEpochMs - REFRESH_MARGIN_MS > Date.now()) {
      return { token: stored.idToken, error: null };
    }
    refreshing ??= refresh(stored).finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  return {
    config,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      viewListeners.add(listener);
      return () => viewListeners.delete(listener);
    },
    /** CloudAccountSource: reports account changes to the cloud account service. */
    addListener: (listener: AccountListener) => {
      accountListeners.add(listener);
      if (snapshot.isLoaded) emitAccount(listener);
      return () => {
        accountListeners.delete(listener);
      };
    },
    /** A current ID token for the relay, refreshed shortly before it expires. */
    readRelayToken: async (): Promise<string | null> => (await readToken(false)).token,
    /** Forces a refresh against id.gmac.io and reports the outcome for diagnostics/recovery. */
    forceRefresh: async (): Promise<{ readonly ok: boolean; readonly error: string | null }> => {
      const result = await readToken(true);
      return { ok: result.token !== null && result.error === null, error: result.error };
    },
    signIn: async (): Promise<OidcSignInOutcome> => {
      const scheme = appScheme();
      if (!scheme)
        return {
          status: "failed",
          message: (await getMessages())(msg("This build has no app link scheme.")),
        };
      const returnTo = `${scheme}://callback`;
      const verifier = base64UrlBytes(ExpoCrypto.getRandomBytes(32));
      const nonce = base64UrlBytes(ExpoCrypto.getRandomBytes(16));
      const challenge = base64UrlBytes(
        new Uint8Array(
          await ExpoCrypto.digest(
            ExpoCrypto.CryptoDigestAlgorithm.SHA256,
            new TextEncoder().encode(verifier),
          ),
        ),
      );
      const state = encodeOidcClientState({ nonce, to: returnTo });
      const result = await WebBrowser.openAuthSessionAsync(
        buildAuthorizeUrl({ config, state, challenge }),
        returnTo,
      );
      if (result.type !== "success") return { status: "cancelled" };
      const callback = parseCallbackUrl(result.url);
      if (!callback) {
        const message = (await getMessages())(msg("Sign-in returned no code."));
        updateMeta({ lastError: message });
        return { status: "failed", message };
      }
      if ("error" in callback) {
        updateMeta({ lastError: callback.error });
        return { status: "failed", message: callback.error };
      }
      if (callback.state !== state) {
        const message = (await getMessages())(msg("Sign-in state did not match. Try again."));
        updateMeta({ lastError: message });
        return { status: "failed", message };
      }
      try {
        const body = await postToken(config, {
          grant_type: "authorization_code",
          code: callback.code,
          redirect_uri: config.redirectUri,
          code_verifier: verifier,
        });
        const session = sessionFromTokenResponse(body, null, Date.now());
        if (!session) {
          const message = (await getMessages())(msg("id.gmac.io returned no ID token."));
          updateMeta({ lastError: message });
          return { status: "failed", message };
        }
        await persist(session);
        publish(session, { lastError: null, lastRefreshAtEpochMs: Date.now() });
        return { status: "signed-in" };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : (await getMessages())(msg("Sign-in failed."));
        updateMeta({ lastError: message });
        return { status: "failed", message };
      }
    },
    signOut: async () => {
      await persist(null).catch(() => undefined);
      publish(null, { lastError: null, lastRefreshAtEpochMs: null });
    },
  };
}

export type OidcSessionStore = ReturnType<typeof createOidcSessionStore>;

function appScheme(): string | null {
  const scheme = Constants.expoConfig?.scheme;
  const value = Array.isArray(scheme) ? scheme[0] : scheme;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function useOidcSnapshot(store: OidcSessionStore): Snapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => null;

/** Unconditional hook for components that work in both OIDC and Clerk builds. */
export function useOptionalOidcSnapshot(store: OidcSessionStore | null): Snapshot | null {
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : emptySnapshot,
    store ? store.getSnapshot : emptySnapshot,
  );
}
