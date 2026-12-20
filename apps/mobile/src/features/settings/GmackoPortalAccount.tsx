import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  type ManagedRelaySession,
  managedRelaySessionAtom,
  requestManagedRelayPortal,
} from "@t3tools/client-runtime/relay";
import type { RelayPortalRequest, RelayPortalResponse } from "@t3tools/contracts/relay";
import Constants from "expo-constants";
import * as WebBrowser from "expo-web-browser";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { cloudAuthMode, useCloudAuth } from "../cloud/cloudAuth";
import { resolveOidcPublicConfig } from "../cloud/publicConfig";
import { SettingsSection } from "./components/SettingsSection";
import { signInToSharedPortal } from "./GmackoPortalAccount.logic";
import { GmackoPortalManager } from "./GmackoPortalManager";

const accountName = "gmackonnect";
const sharedPortal = "https://mcp.gmac.io/";
const usesNathan =
  cloudAuthMode === "oidc" &&
  resolveOidcPublicConfig()?.issuer.replace(/\/+$/u, "") === "https://id.gmac.io/api/auth";

export function GmackoPortalAccount() {
  const gt = useGT();
  const navigation = useNavigation();
  const { isLoaded, isSignedIn, userId } = useCloudAuth();
  const session = useAtomValue(managedRelaySessionAtom);
  if (!usesNathan) return null;
  if (!isLoaded || !isSignedIn || !session || userId !== session.accountId) {
    return (
      <SettingsSection title={accountName}>
        <ListActionRow
          icon="person.crop.circle"
          label={gt`Sign in`}
          description={gt`Sign in to gmackonnect to share the portal across your machines.`}
          loading={!isLoaded}
          onPress={() => navigation.navigate("SettingsAuth")}
        />
      </SettingsSection>
    );
  }
  return <SharedAccount key={session.accountId} session={session} />;
}

async function send(
  session: ManagedRelaySession,
  payload: RelayPortalRequest,
  signal: AbortSignal,
) {
  const result = await runtime.runPromiseExit(
    requestManagedRelayPortal(appAtomRegistry, session, payload),
    { signal },
  );
  return result._tag === "Success" ? result.value : null;
}

async function authorize(url: string, redirect: string, signal: AbortSignal) {
  const dismiss = () => {
    try {
      WebBrowser.dismissAuthSession();
    } catch {
      // Android may leave a Custom Tab open. Its return still cannot complete this attempt.
    }
  };
  signal.addEventListener("abort", dismiss, { once: true });
  try {
    const result = await WebBrowser.openAuthSessionAsync(url, redirect);
    return result.type === "success" ? result.url : null;
  } finally {
    signal.removeEventListener("abort", dismiss);
  }
}

type Action = "connect" | Extract<RelayPortalRequest, { action: "status" | "disconnect" }>;

function SharedAccount({ session }: { readonly session: ManagedRelaySession }) {
  const gt = useGT();
  const [grant, setGrant] = useState<Pick<RelayPortalResponse, "version" | "access">>();
  const version = grant?.version;
  const [busy, setBusy] = useState(true);
  const current = useRef<AbortController | null>(null);
  const run = useCallback(
    (action: Action) => {
      current.current?.abort();
      const attempt = new AbortController();
      current.current = attempt;
      const { signal } = attempt;
      const operation =
        action === "connect"
          ? signInToSharedPortal({
              scheme: Constants.expoConfig?.scheme,
              signal,
              send: (payload) => send(session, payload, signal),
              authorize: (url, redirect) => authorize(url, redirect, signal),
            }).catch(() => null)
          : send(session, action, signal);
      return operation.then((result) => {
        if (signal.aborted) return;
        setBusy(false);
        if (result !== "cancelled") {
          setGrant(result ?? undefined);
        }
      });
    },
    [session],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the current grant once and cancel pending sign-in on an account switch.
  useEffect(() => {
    void run({ action: "status" });
    return () => current.current?.abort();
  }, [run]);

  const scope = gt`Agents on all current and future machines linked to your gmackonnect account can use the tools you allow.`;
  function change(action: Action) {
    const source = current.current;
    if (!source || busy) return;
    const start = () => {
      if (source.signal.aborted) return;
      setBusy(true);
      void run(action);
    };
    if (action !== "connect" && action.action === "status") return start();
    const disconnect = action !== "connect";
    Dialog.confirm({
      title: disconnect
        ? gt`Sign out of the portal on all machines?`
        : gt`Connect the portal to all machines?`,
      message: disconnect
        ? gt`This removes shared portal access. Separate sign-ins on individual machines stay connected.`
        : `${scope}\n\n${gt`gmackonnect stores your shared sign-in and relays cloud tool calls. Keep only the three preselected portal permissions and leave fleet access off.`}`,
      confirmText: disconnect ? gt`Sign out` : version ? gt`Reconnect` : gt`Sign in`,
      destructive: disconnect,
      onConfirm: start,
    });
  }

  return (
    <SettingsSection title={accountName}>
      <ListActionRow
        icon={version === undefined ? "arrow.clockwise" : "cloud"}
        label={
          busy
            ? gt`Working…`
            : version === undefined
              ? gt`Retry`
              : version
                ? gt`Reconnect`
                : gt`Sign in to shared portal`
        }
        description={
          version === undefined && !busy
            ? gt`Could not confirm shared portal access. Retry to check your account.`
            : scope
        }
        detail={
          !version || busy
            ? undefined
            : grant?.access === "restricted"
              ? gt`Restricted`
              : grant?.access === "unknown"
                ? gt`Unknown`
                : gt`Signed in`
        }
        loading={busy}
        onPress={() => change(version === undefined ? { action: "status" } : "connect")}
      />
      <ListActionRow
        icon="globe"
        label={gt`Open portal`}
        description={sharedPortal}
        disabled={busy}
        onPress={() => void tryOpenExternalUrl(sharedPortal)}
      />
      {version && !busy ? (
        <>
          <GmackoPortalManager
            key={version}
            endpoint={sharedPortal + "mcp"}
            manage={async (input, signal) => {
              const result = await send(session, { action: "manage", version, input }, signal);
              if (result?.version === version) return result.portal ?? null;
              // A different phone may have replaced or disconnected the grant. Only refresh reads.
              if (input.action === "status" && !signal.aborted) {
                const latest = await send(session, { action: "status" }, signal);
                if (latest && !signal.aborted) setGrant(latest);
              }
              return null;
            }}
          />
          <ListActionRow
            icon="person.crop.circle"
            label={gt`Sign out of shared portal`}
            tone="danger"
            onPress={() => change({ action: "disconnect", version })}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
