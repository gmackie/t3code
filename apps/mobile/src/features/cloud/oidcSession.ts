import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import { encodeOidcClientState } from "@t3tools/shared/oidcAuth";
import type { CloudAccountSource } from "@t3tools/client-runtime/relay";
import Constants from "expo-constants";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages";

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

function decodeBase64UrlText(value: string): string {
  const padded =
    value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

function jwtStringClaim(token: string, claim: "sub" | "email"): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json: unknown = JSON.parse(decodeBase64UrlText(payload));
    if (typeof json !== "object" || json === null) return null;
    const value = (json as Record<string, unknown>)[claim];
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function jwtSubject(token: string): string | null {
  return jwtStringClaim(token, "sub");
}

/** The account's email from its ID token, for labels. */
export function sessionEmail(session: OidcSession): string | null {
  return jwtStringClaim(session.idToken, "email");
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
  const idToken = typeof record.id_token === "string" ? record.id_token : previous?.idToken;
  if (!idToken) return null;
  const sub = jwtSubject(idToken);
  if (!sub) return null;
  const refreshToken =
    typeof record.refresh_token === "string"
      ? record.refresh_token
      : (previous?.refreshToken ?? "");
  const expiresIn = typeof record.expires_in === "number" ? record.expires_in : 3600;
  return { idToken, refreshToken, sub, expiresAtEpochMs: now + expiresIn * 1000 };
}

function decodeStoredSession(raw: string | null): OidcSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OidcSession> | null;
    if (!parsed?.idToken || !parsed.sub || typeof parsed.expiresAtEpochMs !== "number") {
      return null;
    }
    return {
      idToken: parsed.idToken,
      refreshToken: parsed.refreshToken ?? "",
      sub: parsed.sub,
      expiresAtEpochMs: parsed.expiresAtEpochMs,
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
    throw new Error(`id.gmac.io token request failed (${response.status}).`);
  }
  return response.json();
}

interface Snapshot {
  readonly isLoaded: boolean;
  readonly session: OidcSession | null;
}

type AccountListener = Parameters<CloudAccountSource["addListener"]>[0];

/** The signed-in Nathan account, persisted in the keychain. */
export function createOidcSessionStore(config: OidcPublicConfig) {
  let snapshot: Snapshot = { isLoaded: false, session: null };
  const viewListeners = new Set<() => void>();
  const accountListeners = new Set<AccountListener>();
  let refreshing: Promise<string | null> | null = null;

  const emitAccount = (listener: AccountListener) =>
    // The service waits for a confirmed client before acting on a sign-out.
    listener({
      client: { id: "nathan" },
      user: snapshot.session ? { id: snapshot.session.sub } : null,
    });

  const publish = (session: OidcSession | null) => {
    snapshot = { isLoaded: true, session };
    for (const listener of viewListeners) listener();
    for (const listener of accountListeners) emitAccount(listener);
  };

  const persist = async (session: OidcSession | null) => {
    if (session) await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
    else await SecureStore.deleteItemAsync(SESSION_KEY);
  };

  void SecureStore.getItemAsync(SESSION_KEY).then(
    (raw) => publish(decodeStoredSession(raw)),
    () => publish(null),
  );

  const refresh = async (stored: OidcSession): Promise<string | null> => {
    if (!stored.refreshToken) return stored.idToken;
    try {
      const body = await postToken(config, {
        grant_type: "refresh_token",
        refresh_token: stored.refreshToken,
      });
      const refreshed = sessionFromTokenResponse(body, stored, Date.now());
      if (!refreshed || refreshed.sub !== stored.sub) return stored.idToken;
      await persist(refreshed);
      if (snapshot.session?.sub === refreshed.sub) {
        snapshot = { isLoaded: true, session: refreshed };
      }
      return refreshed.idToken;
    } catch {
      return stored.idToken;
    }
  };

  return {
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
    readRelayToken: async (): Promise<string | null> => {
      const stored = snapshot.session;
      if (!stored) return null;
      if (stored.expiresAtEpochMs - REFRESH_MARGIN_MS > Date.now()) return stored.idToken;
      refreshing ??= refresh(stored).finally(() => {
        refreshing = null;
      });
      return refreshing;
    },
    signIn: async (): Promise<OidcSignInOutcome> => {
      const scheme = appScheme();
      if (!scheme)
        return { status: "failed", message: m(msg("This build has no app link scheme.")) };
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
      if (!callback) return { status: "failed", message: m(msg("Sign-in returned no code.")) };
      if ("error" in callback) return { status: "failed", message: callback.error };
      if (callback.state !== state) {
        return { status: "failed", message: m(msg("Sign-in state did not match. Try again.")) };
      }
      try {
        const body = await postToken(config, {
          grant_type: "authorization_code",
          code: callback.code,
          redirect_uri: config.redirectUri,
          code_verifier: verifier,
        });
        const session = sessionFromTokenResponse(body, null, Date.now());
        if (!session)
          return { status: "failed", message: m(msg("id.gmac.io returned no ID token.")) };
        await persist(session);
        publish(session);
        return { status: "signed-in" };
      } catch (error) {
        return {
          status: "failed",
          message: error instanceof Error ? error.message : m(msg("Sign-in failed.")),
        };
      }
    },
    signOut: async () => {
      await persist(null).catch(() => undefined);
      publish(null);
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
