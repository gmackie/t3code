import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type GmackoPortalInput, type GmackoPortalStatus } from "@t3tools/contracts/agentTools";
import { portalReadDigests, portalTools } from "@t3tools/shared/gmackoPortalAdmin";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SearchField } from "../../components/ui/SearchField";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

type Target = { readonly environmentId: EnvironmentId; readonly endpoint: string };
type Change = Exclude<GmackoPortalInput, { action: "status" }>;
type Section = "connections" | "environments" | "grants" | "activity";

type PortalAccess = {
  readonly endpoint: string;
  readonly manage: (
    input: GmackoPortalInput,
    signal: AbortSignal,
  ) => Promise<GmackoPortalStatus | null>;
};

export function GmackoPortalManager(props: Target | PortalAccess) {
  return "manage" in props ? <PortalControls {...props} /> : <EnvironmentPortal {...props} />;
}

function EnvironmentPortal({ environmentId, endpoint }: Target) {
  const allowed = useAtomValue(serverEnvironment.gmackoPortal.permissionAtom(environmentId));
  const command = useAtomCommand(serverEnvironment.gmackoPortal, { reportFailure: false });
  return allowed ? (
    <PortalControls
      key={JSON.stringify([environmentId, endpoint])}
      endpoint={endpoint}
      manage={async (input, signal) => {
        const result = await command({ environmentId, input }, { signal });
        return result._tag === "Success" ? result.value : null;
      }}
    />
  ) : null;
}

function PortalControls({ endpoint, manage }: PortalAccess) {
  const gt = useGT();
  const [section, setSection] = useState<Section>("connections");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [status, setStatus] = useState<GmackoPortalStatus | null>(null);
  const [failure, setFailure] = useState<"read" | "write" | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const searchInput = useRef<TextInputInstance>(null);
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate pending reads and native confirmations when the account changes.
  useEffect(() => () => request.current?.abort(), []);

  async function run(input: GmackoPortalInput) {
    if (busy) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure(null);
    const result = await manage(input, controller.signal);
    if (controller.signal.aborted) return;
    setBusy(false);
    if (result?.endpoint === endpoint) {
      setStatus(result);
    } else {
      // A write may have succeeded before its readback failed. Require a fresh status.
      setStatus(null);
      setFailure(input.action === "status" ? "read" : "write");
    }
  }

  function confirm(input: Change, label: string, message: string, risky = false) {
    const source = request.current;
    if (busy || !status || !source) return;
    const revoke = input.action === "revoke";
    const enable = !revoke && input.enabled;
    Dialog.confirm({
      title: revoke
        ? gt`Revoke access for ${{ label }}?`
        : enable
          ? gt`Enable ${{ label }}?`
          : gt`Disable ${{ label }}?`,
      message,
      confirmText: revoke ? gt`Revoke` : enable ? gt`Enable` : gt`Disable`,
      destructive: !enable || risky,
      onConfirm: () => {
        if (!source.signal.aborted) void run(input);
      },
    });
  }

  const refresh = () => void run({ endpoint, action: "status" });
  const open = busy || status !== null || failure !== null;
  const sections = [
    { value: "connections", label: gt`Tools` },
    { value: "environments", label: gt`Machines` },
    { value: "grants", label: gt`Access` },
    { value: "activity", label: gt`Activity` },
  ] as const;
  const visible = sections.filter(({ value }) => value === "connections" || status?.[value].length);
  const selected = visible.some(({ value }) => value === section) ? section : "connections";
  const gatekeeper = status?.gatekeeper;
  const notice = gatekeeper?.reviewRequired
    ? gt`Cloud calls are paused until the operator verifies the Gatekeeper release.`
    : gatekeeper?.reconnect
      ? gt`Open the portal to reconnect Gatekeeper.`
      : gatekeeper && !gatekeeper.connected
        ? gt`Open the portal to connect Gatekeeper.`
        : null;
  const search = query.trim().toLowerCase();
  // A connection found by name keeps all its tools. Otherwise only its matching tools stay.
  const matches = (status?.connections ?? []).flatMap((connection) => {
    const tools = status ? portalTools(status, connection) : [];
    if (!search || `${connection.label} ${connection.id}`.toLowerCase().includes(search)) {
      return [{ connection, tools }];
    }
    const found = tools.filter(({ name }) => name.toLowerCase().includes(search));
    return found.length ? [{ connection, tools: found }] : [];
  });

  return (
    <>
      <ListActionRow
        icon={open ? "chevron.up" : "chevron.down"}
        label={gt`Manage portal`}
        description={gt`Changes apply to all clients using this portal account.`}
        loading={busy}
        onPress={() => {
          if (!open) return refresh();
          request.current?.abort();
          setStatus(null);
          setFailure(null);
          setExpanded(null);
          setQuery("");
          setSection("connections");
        }}
      />
      {failure ? (
        <AppText accessibilityRole="alert" className="px-4 text-danger-foreground">
          {failure === "read"
            ? gt`Could not load the portal. Check your sign-in and refresh.`
            : gt`Could not confirm the change. Refresh to check the current state before trying again.`}
        </AppText>
      ) : null}
      {status || failure ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Refresh`}
          disabled={busy}
          onPress={refresh}
        />
      ) : null}
      {status && visible.length > 1 ? (
        <SegmentedControl
          className="mx-3 mb-2"
          role="tab"
          variant="card"
          selected={selected}
          options={visible}
          onSelect={setSection}
        />
      ) : null}
      {status && selected === "connections" ? (
        <>
          {notice || status.connections.length === 0 ? (
            <AppText textRole="footnote" className="px-4 pb-3 text-foreground-muted">
              {notice ?? gt`No cloud connections available.`}
            </AppText>
          ) : null}
          {status.connections.some(({ tools }) => tools.length > 0) ? (
            <View className="flex-row px-3 pb-2">
              <SearchField
                inputRef={searchInput}
                autoFocus={false}
                accessibilityLabel={gt`Search tools`}
                clearAccessibilityLabel={gt`Clear search`}
                placeholder={gt`Search tools`}
                value={query}
                onChangeText={setQuery}
              />
            </View>
          ) : null}
          {search && matches.length === 0 ? (
            <AppText textRole="footnote" className="px-4 pb-3 text-foreground-muted">
              {gt`No tools match your search.`}
            </AppText>
          ) : null}
          {matches.map(({ connection, tools }) => {
            const { id, label, enabled } = connection;
            // A search opens every match.
            const showTools = search !== "" || id === expanded;
            return (
              <View key={id} className="border-t border-border-subtle">
                {search ? (
                  <ListRowLayout
                    label={label}
                    {...(id !== label ? { description: id } : {})}
                    detail={enabled ? gt`Enabled` : gt`Off`}
                  />
                ) : (
                  <ListActionRow
                    icon={showTools ? "chevron.up" : "chevron.down"}
                    label={label}
                    {...(id !== label ? { description: id } : {})}
                    detail={enabled ? gt`Enabled` : gt`Off`}
                    onPress={() => setExpanded(showTools ? null : id)}
                  />
                )}
                {showTools ? (
                  <>
                    {status.canManageConnections && (enabled || status.canEnableConnections) ? (
                      <SettingsSwitchRow
                        label={gt`Enable connection`}
                        value={enabled}
                        disabled={busy}
                        onValueChange={(next) => {
                          const digests = next ? portalReadDigests(connection) : undefined;
                          confirm(
                            {
                              endpoint,
                              action: "connection",
                              id,
                              enabled: next,
                              ...(digests ? { digests } : {}),
                            },
                            label,
                            next
                              ? gt`Only reviewed reads start enabled. Paused tools stay paused.`
                              : gt`Authorized clients will lose access to this connection.`,
                          );
                        }}
                      />
                    ) : null}
                    <ConnectionTools
                      status={status}
                      connection={connection}
                      tools={tools}
                      busy={busy}
                      confirm={confirm}
                    />
                  </>
                ) : null}
              </View>
            );
          })}
        </>
      ) : null}
      {status && selected === "environments"
        ? status.environments.map(({ id, label, enabled }) => (
            <SettingsSwitchRow
              key={id}
              label={label}
              subtitle={id}
              value={enabled}
              disabled={busy || !status.canManageEnvironments}
              onValueChange={(next) =>
                confirm(
                  { endpoint, action: "environment", id, enabled: next },
                  label,
                  next
                    ? gt`Approved T3 sessions can route work here over a live link.`
                    : gt`The portal will stop routing new work here.`,
                )
              }
            />
          ))
        : null}
      {status && selected === "grants"
        ? status.grants.map(({ id, clientId, revoked }) =>
            revoked || !status.canRevoke ? (
              <ListRowLayout
                key={id}
                label={clientId}
                description={id}
                {...(revoked ? { detail: gt`Revoked` } : {})}
              />
            ) : (
              <ListActionRow
                key={id}
                label={gt`Revoke`}
                description={`${clientId} · ${id}`}
                tone="danger"
                disabled={busy}
                onPress={() =>
                  confirm(
                    { endpoint, action: "revoke", id },
                    clientId,
                    gt`This client will need to sign in again to use the portal.`,
                  )
                }
              />
            ),
          )
        : null}
      {status && selected === "activity"
        ? status.activity.map(({ at, action, target, outcome }) => (
            <ListRowLayout
              key={JSON.stringify([at, action, target, outcome])}
              label={target}
              description={`${action} · ${new Date(at).toLocaleString()}`}
              detail={outcome}
            />
          ))
        : null}
    </>
  );
}

function ConnectionTools({
  status,
  connection,
  tools,
  busy,
  confirm,
}: {
  readonly status: GmackoPortalStatus;
  readonly connection: GmackoPortalStatus["connections"][number];
  readonly tools: ReturnType<typeof portalTools>;
  readonly busy: boolean;
  readonly confirm: (input: Change, label: string, message: string, risky?: boolean) => void;
}) {
  const gt = useGT();
  const effects = {
    read: gt`Read only`,
    write: gt`Can make changes`,
    destructive: gt`Can delete data`,
  };
  const states = {
    disabled: gt`Off`,
    paused: gt`Paused`,
    restricted: gt`Restricted`,
    unknown: gt`Unknown`,
    available: gt`Available`,
    new: gt`New, waiting for review`,
    changed: gt`Changed, waiting for review`,
  };
  const { id } = connection;
  return tools.map((tool) => {
    const effect = tool.effect ? effects[tool.effect] : gt`Unreviewed effect`;
    const description = gt`${{ effect }} · ${{ availability: states[tool.availability] }}`;
    if (tool.enabled === null) {
      return <ListRowLayout key={tool.name} label={tool.name} description={description} />;
    }
    return (
      <SettingsSwitchRow
        key={tool.name}
        label={tool.name}
        subtitle={description}
        value={tool.enabled}
        disabled={busy}
        onValueChange={(next) =>
          confirm(
            {
              endpoint: status.endpoint,
              action: "tool",
              id,
              tool: tool.name,
              enabled: next,
              ...(next && tool.digest ? { digest: tool.digest } : {}),
            },
            `${id}.${tool.name}`,
            !next
              ? gt`This hides the tool and blocks calls from all clients on this account.`
              : tool.review === "changed"
                ? gt`${{ effect }}. This tool changed since you turned it on. Authorized clients can use it when permissions allow.`
                : gt`${{ effect }}. Authorized clients can use this tool when permissions allow.`,
            next && (tool.effect !== "read" || tool.review === "changed"),
          )
        }
      />
    );
  });
}
