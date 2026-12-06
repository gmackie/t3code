/**
 * Public PKCE state for a Nathan sign-in.
 *
 * The registered redirect is the relay's HTTPS callback. `to` is a second hop
 * the relay may use: a loopback listener, or the gmacko desktop scheme. The
 * relay refuses anything else so this value cannot become an open redirect.
 */
export interface OidcClientState {
  readonly nonce: string;
  readonly to?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_PATHS = new Set(["/callback", "/oauth/callback"]);
const GMACKO_APP_SCHEME = "t3code-gmacko:";

export function encodeOidcClientState(state: OidcClientState): string {
  const payload: { n: string; to?: string } = { n: state.nonce };
  if (state.to) payload.to = state.to;
  return encodeBase64Url(JSON.stringify(payload));
}

/** Loopback or app-scheme target carried in `state`, or null when there is none or it is not allowed. */
export function oidcReturnTarget(state: string): string | null {
  const parsed = decodeOidcClientState(state);
  const target = parsed?.to;
  if (typeof target !== "string" || target.length === 0) return null;
  return isAllowedOidcReturnTarget(target) ? target : null;
}

export function isAllowedOidcReturnTarget(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === GMACKO_APP_SCHEME) {
    return (
      url.hostname === "callback" || url.pathname === "/callback" || url.pathname === "//callback"
    );
  }
  if (url.protocol !== "http:") return false;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return false;
  if (!LOOPBACK_PATHS.has(url.pathname)) return false;
  return url.port !== "";
}

/**
 * Loopback return target for the desktop app. Its renderer origin (`t3code://app`)
 * cannot be a relay return target, so the main process receives the code here and
 * hands it back to the window that holds the PKCE verifier. Kept apart from the CLI's
 * 34338 so a running `t3 connect login` does not block the desktop sign-in.
 */
export const DESKTOP_OIDC_LOOPBACK_CALLBACK = "http://127.0.0.1:34339/callback";

export type OidcSignInReturn =
  /** The page itself receives the relay's redirect (web on loopback). */
  | { readonly kind: "page"; readonly to: string }
  /** The desktop main process receives it and hands the code back to this window. */
  | { readonly kind: "desktop-loopback"; readonly to: string }
  /** No return target: the relay shows the code to paste. */
  | { readonly kind: "none" };

/** Where a sign-in started from `origin` should come back to. */
export function oidcSignInReturn(origin: string, desktopLoopback: boolean): OidcSignInReturn {
  const page = `${origin}/oauth/callback`;
  if (isAllowedOidcReturnTarget(page)) return { kind: "page", to: page };
  if (desktopLoopback) return { kind: "desktop-loopback", to: DESKTOP_OIDC_LOOPBACK_CALLBACK };
  return { kind: "none" };
}

export interface OidcLoopbackAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly state: string;
  /** Loopback URL the relay forwards the code to. */
  readonly returnTo: string;
}

/** Validates an authorize URL whose state returns to a loopback listener on this computer. */
export function oidcLoopbackAuthorizationRequest(value: string): OidcLoopbackAuthorizationRequest {
  const invalid = () => new Error("Invalid gmackonnect sign-in request.");
  if (value.length > 16_384) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw invalid();
  const states = url.searchParams.getAll("state");
  const state = states[0];
  if (states.length !== 1 || !state) throw invalid();
  const returnTo = oidcReturnTarget(state);
  if (!returnTo) throw invalid();
  const target = new URL(returnTo);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") throw invalid();
  return { authorizationUrl: url.toString(), state, returnTo };
}

/** The callback URL when it carries a single code for the active state; otherwise throws. */
export function oidcLoopbackCallbackUrl(value: string, returnTo: string, state: string): string {
  const url = new URL(value, returnTo);
  const expected = new URL(returnTo);
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 && values[0] ? values[0] : null;
  };
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    single("state") !== state ||
    !single("code")
  ) {
    throw new Error("This response does not belong to the active sign-in.");
  }
  return url.toString();
}

export interface OidcJwtClaims {
  readonly sub?: string;
  readonly email?: string;
  readonly exp?: number;
  readonly iss?: string;
}

/** Reads unverified display/expiry claims from an OIDC ID token payload. */
export function oidcJwtClaims(token: string): OidcJwtClaims | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.sub === "string" && record.sub.length > 0 ? { sub: record.sub } : {}),
      ...(typeof record.email === "string" && record.email.length > 0
        ? { email: record.email }
        : {}),
      ...(typeof record.exp === "number" && Number.isFinite(record.exp) ? { exp: record.exp } : {}),
      ...(typeof record.iss === "string" && record.iss.length > 0 ? { iss: record.iss } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Computes when an ID token stops being accepted by the relay.
 * Uses the JWT's own `exp` claim when present so a long access-token `expires_in`
 * never hides an already-expired ID token.
 */
export function oidcIdTokenExpiryMs(
  idToken: string,
  expiresInSeconds: unknown,
  nowMs: number,
): number {
  const claims = oidcJwtClaims(idToken);
  const jwtExpMs = claims?.exp !== undefined ? claims.exp * 1_000 : null;
  const fallbackMs =
    typeof expiresInSeconds === "number" &&
    Number.isFinite(expiresInSeconds) &&
    expiresInSeconds > 0
      ? nowMs + expiresInSeconds * 1_000
      : nowMs + 3_600_000;
  return jwtExpMs !== null ? Math.min(jwtExpMs, fallbackMs) : fallbackMs;
}

/** Extracts an actionable error line from an OAuth2/OIDC error response body. */
export function extractOidcErrorMessage(
  status: number,
  bodyText: string,
  fallback: string,
): string {
  const trimmed = bodyText.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const description =
          typeof record.error_description === "string" ? record.error_description.trim() : "";
        const code = typeof record.error === "string" ? record.error.trim() : "";
        if (description && code && description !== code) {
          return `${fallback} (${status}: ${code}: ${description})`;
        }
        if (description) return `${fallback} (${status}: ${description})`;
        if (code) return `${fallback} (${status}: ${code})`;
      }
    } catch {
      // Non-JSON body; fall back to status only to avoid leaking HTML pages.
    }
  }
  return `${fallback} (${status})`;
}

function decodeOidcClientState(
  state: string,
): { readonly n?: unknown; readonly to?: unknown } | null {
  try {
    const json = new TextDecoder().decode(decodeBase64Url(state));
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null) return null;
    return value as { n?: unknown; to?: unknown };
  } catch {
    return null;
  }
}

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array {
  const padded =
    value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
