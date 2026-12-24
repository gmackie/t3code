import { getMessages, msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import type { MessageResolver } from "../../i18n/messages";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { cloudAuthMode, oidcSessionStore, useCloudAuth } from "../cloud/cloudAuth";
import { useManagedRelayEnvironments } from "../cloud/managedRelayState";
import { sessionEmail, useOptionalOidcSnapshot } from "../cloud/oidcSession";
import { resolveCloudPublicConfig, resolveOidcPublicConfig } from "../cloud/publicConfig";
import { SettingsSection } from "../settings/components/SettingsSection";

interface ProbeStatus {
  readonly ok: boolean;
  readonly detail: string;
  readonly checkedAt: string;
}

async function probeEndpoint(url: string, label: string): Promise<ProbeStatus> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(url, { method: "GET", signal: controller.signal });
      const durationMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: response.ok,
        detail: response.ok
          ? (await getMessages())(
              msg`HTTP ${{ status: response.status }} · ${{ duration: durationMs }}ms`,
            )
          : (await getMessages())(msg`${{ label: label }} HTTP ${{ status: response.status }}`),
        checkedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      ok: false,
      detail:
        error instanceof Error
          ? error.message
          : (await getMessages())(msg`${{ label: label }} unreachable`),
      checkedAt,
    };
  }
}

function formatExpiry(expiresAtEpochMs: number | null, resolve: MessageResolver): string {
  if (expiresAtEpochMs === null) return resolve(msg("Signed out"));
  const remainingSec = Math.round((expiresAtEpochMs - Date.now()) / 1_000);
  if (remainingSec <= 0) return resolve(msg("Expired"));
  const mins = Math.floor(remainingSec / 60);
  return mins >= 60
    ? resolve(msg`~${{ hours: Math.floor(mins / 60) }}h ${{ minutes: mins % 60 }}m left`)
    : resolve(msg`~${{ minutes: mins }}m left`);
}

function DetailRow(props: {
  readonly label: string;
  readonly value: string;
  readonly tone?: "default" | "danger";
  readonly first?: boolean;
}) {
  return (
    <View className={`gap-0.5 px-4 py-3 ${props.first ? "" : "border-t border-border/60"}`}>
      <Text className="text-xs font-medium uppercase text-foreground-muted">{props.label}</Text>
      <Text
        className={`text-sm ${props.tone === "danger" ? "text-danger" : "text-foreground"}`}
        selectable
      >
        {props.value}
      </Text>
    </View>
  );
}

export function GmackonnectDiagnosticsSection() {
  const gt = useGT();
  const m = useMessages();
  const cloudConfig = resolveCloudPublicConfig();
  const oidcConfig = resolveOidcPublicConfig(cloudConfig);
  const { isSignedIn, userId, email } = useCloudAuth();
  const oidcSnapshot = useOptionalOidcSnapshot(oidcSessionStore);
  const relayEnvs = useManagedRelayEnvironments();

  const [relayProbe, setRelayProbe] = useState<ProbeStatus | null>(null);
  const [idpProbe, setIdpProbe] = useState<ProbeStatus | null>(null);
  const [probing, setProbing] = useState(false);
  const [refreshingToken, setRefreshingToken] = useState(false);
  const [copied, setCopied] = useState(false);

  const relayUrl = cloudConfig.relay.url;
  const issuer = oidcConfig?.issuer ?? null;

  const runLiveProbes = async () => {
    setProbing(true);
    try {
      const jobs: Array<Promise<unknown>> = [];
      if (relayUrl) {
        jobs.push(
          probeEndpoint(`${relayUrl.replace(/\/$/u, "")}/health`, "Relay").then(setRelayProbe),
        );
      }
      if (issuer) {
        jobs.push(
          probeEndpoint(
            `${issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`,
            "id.gmac.io",
          ).then(setIdpProbe),
        );
      }
      relayEnvs.refresh();
      await Promise.all(jobs);
    } finally {
      setProbing(false);
    }
  };

  const forceRefreshToken = async () => {
    if (!oidcSessionStore) return;
    setRefreshingToken(true);
    try {
      const result = await oidcSessionStore.forceRefresh();
      Dialog.alert(
        result.ok ? gt`Token refreshed` : gt`Refresh failed`,
        result.error ?? gt`Received a fresh ID token from id.gmac.io.`,
      );
      if (result.ok) relayEnvs.refresh();
    } finally {
      setRefreshingToken(false);
    }
  };

  const resetSignIn = () => {
    const store = oidcSessionStore;
    if (!store) return;
    Dialog.confirm({
      title: gt`Reset gmackonnect sign-in?`,
      message: gt`Clears the saved id.gmac.io session on this device so you can sign in fresh.`,
      confirmText: gt`Reset session`,
      onConfirm: () => {
        void store.signOut();
      },
    });
  };

  const copyReport = async () => {
    const report = {
      capturedAt: new Date().toISOString(),
      authMode: cloudAuthMode,
      relayUrl,
      oidcIssuer: issuer,
      oidcClientId: oidcConfig?.clientId ?? null,
      oidcRedirectUri: oidcConfig?.redirectUri ?? null,
      relayProbe,
      idpProbe,
      account: {
        isSignedIn,
        userId,
        email: email ?? (oidcSnapshot?.session ? sessionEmail(oidcSnapshot.session) : null),
        expiresAt: oidcSnapshot?.session
          ? new Date(oidcSnapshot.session.expiresAtEpochMs).toISOString()
          : null,
        hasRefreshToken: Boolean(oidcSnapshot?.session?.refreshToken),
        lastRefreshAt: oidcSnapshot?.lastRefreshAtEpochMs
          ? new Date(oidcSnapshot.lastRefreshAtEpochMs).toISOString()
          : null,
        lastError: oidcSnapshot?.lastError ?? null,
      },
      relayEnvironments: (relayEnvs.data ?? []).map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        providerKind: env.endpoint.providerKind,
        httpBaseUrl: env.endpoint.httpBaseUrl,
      })),
    };
    const ok = await tryCopyTextWithHaptic(JSON.stringify(report, null, 2), {
      target: "gmackonnect diagnostics",
    });
    if (ok) setCopied(true);
  };

  return (
    <View className="gap-3">
      <SettingsSection title={gt`gmackonnect diagnostics`}>
        <DetailRow
          first
          label={gt`Relay`}
          value={`${relayUrl ?? gt`Not configured`}${relayProbe ? ` (${relayProbe.detail})` : ""}`}
          tone={relayProbe && !relayProbe.ok ? "danger" : "default"}
        />
        {issuer ? (
          <DetailRow
            label={gt`Identity provider`}
            value={`${issuer}${idpProbe ? ` (${idpProbe.detail})` : ""}`}
            tone={idpProbe && !idpProbe.ok ? "danger" : "default"}
          />
        ) : null}
        <DetailRow
          label={gt`Account`}
          value={
            isSignedIn
              ? `${email ?? userId ?? gt`Signed in`} · ${formatExpiry(oidcSnapshot?.session?.expiresAtEpochMs ?? null, m)}`
              : gt`Signed out`
          }
        />
        {oidcSnapshot?.lastError ? (
          <DetailRow label={gt`Last auth error`} value={oidcSnapshot.lastError} tone="danger" />
        ) : null}
        <DetailRow
          label={gt`Relay environments`}
          value={
            (relayEnvs.data ?? []).length > 0
              ? (relayEnvs.data ?? []).map((env) => env.label).join(", ")
              : gt`None discovered`
          }
        />
      </SettingsSection>

      <SettingsSection title={gt`gmackonnect recovery`}>
        <SettingsActionRow
          icon="arrow.clockwise"
          label={probing ? gt`Checking relay & id.gmac.io…` : gt`Run live checks`}
          disabled={probing}
          onPress={() => void runLiveProbes()}
        />
        {oidcSessionStore ? (
          <SettingsActionRow
            icon="arrow.clockwise"
            label={refreshingToken ? gt`Refreshing token…` : gt`Refresh id.gmac.io token`}
            disabled={refreshingToken || !isSignedIn}
            onPress={() => void forceRefreshToken()}
          />
        ) : null}
        {oidcSessionStore ? (
          <SettingsActionRow
            icon="trash"
            label={gt`Reset local sign-in session`}
            onPress={resetSignIn}
          />
        ) : null}
        <SettingsActionRow
          icon={copied ? "checkmark" : "doc.on.doc"}
          label={copied ? gt`Copied gmackonnect report` : gt`Copy gmackonnect report`}
          onPress={() => void copyReport()}
        />
      </SettingsSection>
    </View>
  );
}
