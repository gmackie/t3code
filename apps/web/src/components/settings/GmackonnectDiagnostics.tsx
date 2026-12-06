import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  formatConnectReachable,
  type EnvironmentCloudLinkStateResult,
  type EnvironmentCloudRecoverAction,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CopyIcon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { recoverEnvironmentCloudLink, readLinkState } from "~/cloud/linkEnvironmentAtoms";
import { useManagedRelayEnvironments } from "~/cloud/managedRelayState";
import { useOidcDiagnostics } from "~/cloud/NathanAuthShell";
import { oidcPublicConfig, resolveCloudPublicConfig } from "~/cloud/publicConfig";
import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { m as resolveMessage } from "~/i18n/messages";
import { peerLinkEnvironment, useLinkThroughRoutes } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface HttpProbeResult {
  readonly url: string;
  readonly ok: boolean;
  readonly status: number | null;
  readonly durationMs: number;
  readonly detail: string;
  readonly checkedAt: string;
}

async function runHttpProbe(url: string, label: string): Promise<HttpProbeResult> {
  const startedAt = performance.now();
  const checkedAt = new Date().toISOString();
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (!response.ok) {
      return {
        url,
        ok: false,
        status: response.status,
        durationMs,
        detail: resolveMessage(
          msg("{label} returned HTTP {status}", { label, status: response.status }),
        ),
        checkedAt,
      };
    }
    return {
      url,
      ok: true,
      status: response.status,
      durationMs,
      detail: resolveMessage(
        msg("HTTP {status} · {duration}ms", { status: response.status, duration: durationMs }),
      ),
      checkedAt,
    };
  } catch (error) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    return {
      url,
      ok: false,
      status: null,
      durationMs,
      detail:
        error instanceof Error
          ? error.message
          : resolveMessage(msg("Failed to reach {label}", { label })),
      checkedAt,
    };
  }
}

function formatExpirySummary(expiresAtEpochMs: number | null): string {
  if (expiresAtEpochMs === null) return resolveMessage(msg("Not signed in"));
  const remainingSec = Math.round((expiresAtEpochMs - Date.now()) / 1_000);
  const time = new Date(expiresAtEpochMs).toLocaleTimeString();
  if (remainingSec <= 0) return resolveMessage(msg("Expired ({time})", { time }));
  const mins = Math.floor(remainingSec / 60);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return resolveMessage(
      msg("Valid for ~{hours}h {minutes}m (until {time})", {
        hours: hrs,
        minutes: mins % 60,
        time,
      }),
    );
  }
  return resolveMessage(msg("Valid for ~{minutes}m (until {time})", { minutes: mins, time }));
}

function StatusPill(props: { readonly ok: boolean | null; readonly label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium">
      {props.ok === true ? (
        <CheckCircle2Icon className="size-3.5 text-success" />
      ) : props.ok === false ? (
        <XCircleIcon className="size-3.5 text-destructive" />
      ) : (
        <AlertTriangleIcon className="size-3.5 text-warning" />
      )}
      <span>{props.label}</span>
    </span>
  );
}

export function GmackonnectDiagnostics({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const publicConfig = resolveCloudPublicConfig();
  const oidc = useOidcDiagnostics();
  const relayEnvironments = useManagedRelayEnvironments();
  const relayEnvironmentList = relayEnvironments.data ?? [];
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const canWriteRelay = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const canReadPeerLinks = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWritePeerLinks = useEnvironmentScope(environmentId, AuthAccessWriteScope);

  const readHostLinkState = useAtomCommand(readLinkState, { reportFailure: false });
  const recoverHostLink = useAtomCommand(recoverEnvironmentCloudLink, { reportFailure: false });
  const updatePeerUrls = useAtomCommand(peerLinkEnvironment.updateUrls, { reportFailure: false });
  const peerLinksQuery = useEnvironmentQuery(
    canReadPeerLinks ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
    m,
  );
  const linkThroughRoutes = useLinkThroughRoutes(environmentId, canReadPeerLinks);
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const [hostLinkState, setHostLinkState] = useState<EnvironmentCloudLinkStateResult | null>(null);
  const [hostLinkError, setHostLinkError] = useState<string | null>(null);
  const [relayProbe, setRelayProbe] = useState<HttpProbeResult | null>(null);
  const [idpProbe, setIdpProbe] = useState<HttpProbeResult | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [repairingPeerId, setRepairingPeerId] = useState<EnvironmentId | null>(null);

  const configuredRelayUrl = publicConfig.relayUrl;
  const configuredIssuer = oidc?.issuer ?? oidcPublicConfig()?.issuer ?? null;

  const refreshHostState = async () => {
    if (!canReadRelay) return;
    const result = await readHostLinkState({ target: { environmentId } });
    if (result._tag === "Success") {
      setHostLinkState(result.value);
      setHostLinkError(null);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setHostLinkError(
        thrownErrorMessage(failure, resolveMessage) ?? gt("Could not read host link state."),
      );
    }
  };

  const runLiveDiagnostics = async () => {
    setIsProbing(true);
    try {
      const tasks: Array<Promise<unknown>> = [refreshHostState()];
      if (configuredRelayUrl) {
        tasks.push(
          runHttpProbe(`${configuredRelayUrl.replace(/\/$/u, "")}/health`, "Relay").then(
            setRelayProbe,
          ),
        );
      }
      if (configuredIssuer) {
        const discoveryUrl = `${configuredIssuer.replace(/\/$/u, "")}/.well-known/openid-configuration`;
        tasks.push(runHttpProbe(discoveryUrl, "OIDC discovery").then(setIdpProbe));
      }
      if (canReadPeerLinks) {
        peerLinksQuery.refresh();
      }
      relayEnvironments.refresh();
      await Promise.all(tasks);
    } finally {
      setIsProbing(false);
    }
  };

  const runRecoveryAction = async (action: EnvironmentCloudRecoverAction) => {
    if (action === "reset_local_link") {
      const confirmed = await requestConfirmDialog(
        gt(
          "Reset local gmackonnect link? This stops the local tunnel and clears this host's stored relay credentials so you can link it cleanly to {relay}.",
          { relay: configuredRelayUrl ?? "gmackonnect" },
        ),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    setPendingAction(action);
    try {
      const result = await recoverHostLink({ target: { environmentId }, action });
      if (result._tag === "Success") {
        setHostLinkState(result.value.linkState);
        setHostLinkError(null);
        toastManager.add({
          type: result.value.ok ? "success" : "warning",
          title: result.value.ok ? gt("Recovery completed") : gt("Recovery needs attention"),
          description: result.value.message,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Recovery failed"),
          description:
            thrownErrorMessage(failure, resolveMessage) ?? gt("Could not run recovery action."),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const refreshOidcToken = async () => {
    if (!oidc) return;
    setPendingAction("refresh_token");
    try {
      const outcome = await oidc.forceRefresh();
      toastManager.add({
        type: outcome.ok ? "success" : "error",
        title: outcome.ok ? gt("Session token refreshed") : gt("Could not refresh session"),
        description: outcome.error ?? gt("Received a fresh ID token from id.gmac.io."),
      });
      if (outcome.ok) relayEnvironments.refresh();
    } finally {
      setPendingAction(null);
    }
  };

  const resetOidcSession = async () => {
    if (!oidc) return;
    const confirmed = await requestConfirmDialog(
      gt(
        "Reset local sign-in session? Clears the stored id.gmac.io token on this device so you can sign in fresh.",
      ),
      { variant: "destructive" },
    );
    if (!confirmed) return;
    oidc.resetSession();
    toastManager.add({
      type: "info",
      title: gt("Sign-in session cleared"),
      description: gt("Sign in again with id.gmac.io to reconnect to gmackonnect."),
    });
  };

  const candidateUrlsForPeer = (link: PeerLinkSummary): ReadonlyArray<string> => {
    const discovered = new Set<string>();
    const route = linkThroughRoutes.get(link.environmentId);
    if (route) {
      for (const url of route.urls) discovered.add(url);
    }
    const relayEnv = relayEnvironmentList.find((env) => env.environmentId === link.environmentId);
    if (relayEnv?.endpoint.httpBaseUrl) {
      discovered.add(relayEnv.endpoint.httpBaseUrl.replace(/\/$/u, ""));
    }
    for (const existing of link.urls) {
      // Keep non-stale existing routes too; the server filters to those that answer as this peer.
      if (!existing.includes(".t3coderelay.com")) discovered.add(existing);
    }
    return [...discovered];
  };

  const repairPeerUrls = async (link: PeerLinkSummary) => {
    const urls = candidateUrlsForPeer(link);
    const first = urls[0];
    if (!first) {
      toastManager.add({
        type: "warning",
        title: gt("No alternate addresses known"),
        description: gt(
          "Refresh gmackonnect or connect {label} first so its current tunnel or Tailscale address is discovered.",
          { label: link.label },
        ),
      });
      return;
    }
    setRepairingPeerId(link.environmentId);
    try {
      const result = await updatePeerUrls({
        environmentId,
        input: { environmentId: link.environmentId, urls: [first, ...urls.slice(1)] },
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt("Updated peer routes"),
          description: gt("{label} now uses: {urls}", {
            label: link.label,
            urls: result.value.urls.join(", "),
          }),
        });
        peerLinksQuery.refresh();
      } else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Could not update peer routes"),
          description:
            thrownErrorMessage(failure, resolveMessage) ??
            gt("None of the candidate addresses answered as {label}.", { label: link.label }),
        });
      }
    } finally {
      setRepairingPeerId(null);
    }
  };

  const copyDiagnosticsBundle = () => {
    const bundle = {
      capturedAt: new Date().toISOString(),
      environmentId,
      configuredRelayUrl,
      configuredIssuer,
      relayProbe,
      idpProbe,
      oidc: oidc
        ? {
            issuer: oidc.issuer,
            clientId: oidc.clientId,
            redirectUri: oidc.redirectUri,
            isSignedIn: oidc.isSignedIn,
            userId: oidc.userId,
            email: oidc.email,
            expiresAt: oidc.expiresAtEpochMs ? new Date(oidc.expiresAtEpochMs).toISOString() : null,
            hasRefreshToken: oidc.hasRefreshToken,
            lastRefreshAt: oidc.lastRefreshAtEpochMs
              ? new Date(oidc.lastRefreshAtEpochMs).toISOString()
              : null,
            lastError: oidc.lastError,
          }
        : null,
      hostLinkState,
      hostLinkError,
      relayEnvironments: relayEnvironmentList.map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        providerKind: env.endpoint.providerKind,
        httpBaseUrl: env.endpoint.httpBaseUrl,
        linkedAt: env.linkedAt,
      })),
      peerLinks: (peerLinksQuery.data?.links ?? []).map((link) => ({
        environmentId: link.environmentId,
        label: link.label,
        status: link.status,
        urls: link.urls,
        lastError: link.lastError,
        expiresAt: DateTime.formatIso(link.expiresAt),
        urlChecks: link.urlChecks ?? [],
      })),
    };
    copyToClipboard(JSON.stringify(bundle, null, 2));
    toastManager.add({
      type: "success",
      title: gt("Copied gmackonnect diagnostics"),
      description: gt("Redacted JSON snapshot copied to clipboard."),
    });
  };

  const peerLinks = peerLinksQuery.data?.links ?? [];

  return (
    <SettingsSection
      title={gt("gmackonnect Diagnostics & Recovery")}
      headerAction={
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={isProbing}
            onClick={() => void runLiveDiagnostics()}
          >
            <RefreshCwIcon />
            {isProbing ? gt("Checking…") : gt("Run live checks")}
          </Button>
          <Button size="xs" variant="outline" onClick={copyDiagnosticsBundle}>
            <CopyIcon />
            {isCopied ? gt("Copied") : gt("Copy report")}
          </Button>
        </div>
      }
    >
      <SettingsRow
        title={gt("Relay & Identity endpoints")}
        description={gt("Relay: {relay} · Identity: {issuer}", {
          relay: configuredRelayUrl ?? gt("Not configured"),
          issuer: configuredIssuer ?? gt("Clerk / default"),
        })}
        control={
          <div className="flex flex-wrap items-center gap-3">
            {relayProbe ? (
              <StatusPill
                ok={relayProbe.ok}
                label={gt("Relay: {detail}", { detail: relayProbe.detail })}
              />
            ) : (
              <StatusPill ok={null} label={gt("Relay: not probed")} />
            )}
            {configuredIssuer ? (
              idpProbe ? (
                <StatusPill
                  ok={idpProbe.ok}
                  label={gt("IdP: {detail}", { detail: idpProbe.detail })}
                />
              ) : (
                <StatusPill ok={null} label={gt("IdP: not probed")} />
              )
            ) : null}
          </div>
        }
      />

      {oidc ? (
        <SettingsRow
          title={gt("id.gmac.io sign-in session")}
          description={
            oidc.isSignedIn
              ? gt("{account} · {expiry} · Refresh token: {refresh}", {
                  account: oidc.email ?? oidc.userId ?? gt("Signed in"),
                  expiry: formatExpirySummary(oidc.expiresAtEpochMs),
                  refresh: oidc.hasRefreshToken ? gt("present") : gt("missing"),
                })
              : gt("Signed out · Client: {clientId} · Redirect: {redirectUri}", {
                  clientId: oidc.clientId,
                  redirectUri: oidc.redirectUri,
                })
          }
          status={
            oidc.lastError ? (
              <span className="text-xs text-destructive">{oidc.lastError}</span>
            ) : undefined
          }
          control={
            <div className="flex flex-wrap items-center gap-1.5">
              {oidc.isSignedIn ? (
                <>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={pendingAction !== null}
                    onClick={() => void refreshOidcToken()}
                  >
                    {gt("Refresh token")}
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={pendingAction !== null}
                    onClick={() => void resetOidcSession()}
                  >
                    {gt("Reset session")}
                  </Button>
                </>
              ) : (
                <Button size="xs" variant="outline" onClick={oidc.openAuthPrompt}>
                  {gt("Sign in")}
                </Button>
              )}
            </div>
          }
        />
      ) : null}

      <SettingsRow
        title={gt("Host tunnel & relay link")}
        description={
          hostLinkState
            ? hostLinkState.linked
              ? [
                  `Linked relay: ${hostLinkState.relayUrl ?? "unknown"}`,
                  hostLinkState.tunnelHostname ? `Tunnel: ${hostLinkState.tunnelHostname}` : null,
                  hostLinkState.connectorPid
                    ? `cloudflared PID ${hostLinkState.connectorPid}`
                    : null,
                  hostLinkState.reachability?.status === "reachable"
                    ? formatConnectReachable(hostLinkState.reachability)
                    : hostLinkState.reachability?.status === "unreachable"
                      ? `Unreachable (${hostLinkState.reachability.cause}): ${hostLinkState.reachability.reason}`
                      : "Reachability not checked yet",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : gt("Not linked to a relay on this host.")
            : (hostLinkError ??
              gt("Click “Run live checks” to inspect this host's tunnel and relay state."))
        }
        status={
          hostLinkState?.relayUrlMismatch ? (
            <span className="text-xs font-medium text-warning-foreground">
              {gt(
                "Relay mismatch: host is linked to {stored}, but this build targets {configured}. Reset the local link and re-enable gmackonnect.",
                {
                  stored: hostLinkState.relayUrl ?? "unknown",
                  configured: hostLinkState.configuredRelayUrl ?? "unknown",
                },
              )}
            </span>
          ) : hostLinkState?.reachability?.status === "unreachable" ? (
            <span className="text-xs text-destructive">
              {hostLinkState.reachability.fix}
              {hostLinkState.reachability.hint ? ` (${hostLinkState.reachability.hint})` : ""}
            </span>
          ) : undefined
        }
        control={
          canWriteRelay ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={pendingAction !== null}
                onClick={() => void runRecoveryAction("recheck_reachability")}
              >
                {gt("Check tunnel")}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={pendingAction !== null}
                onClick={() => void runRecoveryAction("restart_tunnel")}
              >
                {gt("Restart tunnel")}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={pendingAction !== null}
                onClick={() => void runRecoveryAction("reconcile_tunnel")}
              >
                {gt("Reconcile")}
              </Button>
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={pendingAction !== null}
                onClick={() => void runRecoveryAction("reset_local_link")}
              >
                {gt("Reset link")}
              </Button>
            </div>
          ) : undefined
        }
      />

      <SettingsRow
        title={gt("Account environments on relay")}
        description={
          relayEnvironmentList.length > 0
            ? relayEnvironmentList
                .map(
                  (env) =>
                    `${env.label} (${env.endpoint.httpBaseUrl.replace(/^https?:\/\//u, "").replace(/\/$/u, "")})`,
                )
                .join(" · ")
            : gt("No environments discovered on the current relay account.")
        }
        control={
          <Button size="xs" variant="outline" onClick={() => relayEnvironments.refresh()}>
            {gt("Refresh list")}
          </Button>
        }
      />

      {canReadPeerLinks ? (
        <SettingsRow
          title={gt("Linked peer routes ({count})", { count: peerLinks.length })}
          description={
            peerLinks.length === 0
              ? gt("No linked environments on this host.")
              : gt("Per-address reachability and stale route repair for machine-to-machine links.")
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={peerLinksQuery.isPending}
              onClick={() => peerLinksQuery.refresh()}
            >
              {gt("Re-probe peers")}
            </Button>
          }
        >
          {peerLinks.length > 0 ? (
            <div className="mt-2 space-y-2">
              {peerLinks.map((link) => {
                const hasStaleLegacyUrl = link.urls.some((url) => url.includes(".t3coderelay.com"));
                return (
                  <div
                    key={link.environmentId}
                    className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <StatusPill
                          ok={link.status === "reachable"}
                          label={`${link.label} · ${link.status}`}
                        />
                        {hasStaleLegacyUrl ? (
                          <span className="text-warning-foreground">
                            {gt("Contains legacy t3coderelay.com route")}
                          </span>
                        ) : null}
                      </div>
                      {canWritePeerLinks ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={repairingPeerId === link.environmentId}
                          onClick={() => void repairPeerUrls(link)}
                        >
                          {repairingPeerId === link.environmentId
                            ? gt("Updating…")
                            : gt("Refresh routes")}
                        </Button>
                      ) : null}
                    </div>
                    {link.urlChecks && link.urlChecks.length > 0 ? (
                      <ul className="mt-1.5 space-y-1 font-mono text-2xs text-muted-foreground">
                        {link.urlChecks.map((check) => (
                          <li key={check.url} className="flex flex-wrap items-center gap-2">
                            <span
                              className={check.ok ? "text-success-foreground" : "text-destructive"}
                            >
                              {check.ok ? gt("OK") : gt("FAIL")}
                            </span>
                            <span className="break-all text-foreground">{check.url}</span>
                            <span>{check.durationMs}ms</span>
                            {check.error ? (
                              <span className="text-destructive">{check.error}</span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="mt-1 font-mono text-2xs text-muted-foreground">
                        {link.urls.join(" · ")}
                      </div>
                    )}
                    {link.lastError ? (
                      <p className="mt-1 text-2xs text-destructive">{link.lastError}</p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}
