import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type GmackoPortalInput, type GmackoPortalStatus } from "@t3tools/contracts/agentTools";
import { portalReadDigests, portalTools } from "@t3tools/shared/gmackoPortalAdmin";
import { T, useGT } from "gt-react";
import { ActivityIcon, CloudIcon, MonitorIcon, RefreshCwIcon, ShieldIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

type Change = {
  input: Exclude<GmackoPortalInput, { action: "status" }>;
  label: string;
  /** A tool's own confirmation text, and whether turning it on deserves a warning. */
  message?: string;
  risky?: boolean;
};
type Section = "connections" | "environments" | "grants" | "activity";
type View =
  | GmackoPortalStatus
  | { pending: "read" }
  // A save keeps the last state on screen, so the list doesn't jump back to the top.
  | { pending: "write"; previous: GmackoPortalStatus | null }
  | "read-error"
  | "write-error";

export function GmackoPortalManager({
  environmentId,
  endpoint,
}: {
  readonly environmentId: EnvironmentId;
  readonly endpoint: string;
}) {
  const allowed = useAtomValue(serverEnvironment.gmackoPortal.permissionAtom(environmentId));
  return allowed ? <PortalDialog environmentId={environmentId} endpoint={endpoint} /> : null;
}

function PortalDialog({
  environmentId,
  endpoint,
}: {
  environmentId: EnvironmentId;
  endpoint: string;
}) {
  const gt = useGT();
  const command = useAtomCommand(serverEnvironment.gmackoPortal, { reportFailure: false });
  const [view, setView] = useState<View | null>(null);
  const [selected, setSelected] = useState<Section>("connections");
  const [pending, setPending] = useState<Change | null>(null);
  const busy = typeof view === "object" && view !== null && "pending" in view;
  const status =
    typeof view !== "object" || view === null
      ? null
      : !("pending" in view)
        ? view
        : view.pending === "write"
          ? view.previous
          : null;

  const run = async (input: GmackoPortalInput) => {
    if (busy) return;
    const read = input.action === "status";
    setPending(null);
    const request: View = read ? { pending: "read" } : { pending: "write", previous: status };
    setView(request);
    const result = await command({ environmentId, input });
    setView((current) => {
      if (current !== request) return current;
      return result._tag === "Success" ? result.value : read ? "read-error" : "write-error";
    });
  };
  const refresh = () => void run({ endpoint, action: "status" });

  const sections = [
    { id: "connections", label: gt`Connections`, icon: CloudIcon },
    { id: "environments", label: gt`Environments`, icon: MonitorIcon },
    { id: "grants", label: gt`Access`, icon: ShieldIcon },
    { id: "activity", label: gt`Activity`, icon: ActivityIcon },
  ] as const;
  const visible = sections.filter(({ id }) => {
    if (id === "environments") return status?.canManageEnvironments || status?.environments.length;
    if (id === "grants") return status?.canRevoke || status?.grants.length;
    if (id === "activity") return status?.canRevoke || status?.activity.length;
    return true;
  });
  const section = visible.some(({ id }) => id === selected) ? selected : "connections";
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(open) => {
        if (open) {
          setSelected("connections");
          refresh();
        } else {
          setPending(null);
          setView(null);
        }
      }}
    >
      <DialogTrigger render={<Button variant="secondary" size="sm" />}>
        <T>Manage portal</T>
      </DialogTrigger>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Manage portal</T>
          </DialogTitle>
          <DialogDescription>
            <span className="wrap-anywhere">{endpoint}</span>
          </DialogDescription>
          {status && visible.length > 1 ? (
            <div className="flex flex-wrap gap-1 pt-2">
              {visible.map(({ id, label, icon: Icon }) => (
                <Button
                  key={id}
                  size="sm"
                  aria-pressed={section === id}
                  variant={section === id ? "secondary" : "ghost-muted"}
                  onClick={() => setSelected(id)}
                >
                  <Icon aria-hidden />
                  {label}
                </Button>
              ))}
            </div>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="min-h-40 space-y-3 text-sm" aria-busy={busy}>
            {status ? (
              <SectionRows section={section} status={status} busy={busy} confirm={setPending} />
            ) : null}
            {busy ? (
              <p role="status" className="text-muted-foreground">
                {view.pending === "read" ? gt`Loading portal…` : gt`Saving change…`}
              </p>
            ) : null}
            {view === "read-error" || view === "write-error" ? (
              <p role="alert" className="text-destructive-foreground">
                {view === "read-error"
                  ? gt`Could not load the portal. Check your sign-in and refresh.`
                  : gt`Could not confirm the change. Refresh to check the current state before trying again.`}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={refresh} disabled={busy}>
            <RefreshCwIcon aria-hidden />
            <T>Refresh</T>
          </Button>
        </DialogFooter>
        {pending ? (
          <ConfirmChange
            change={pending}
            cancel={() => setPending(null)}
            apply={() => void run(pending.input)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function SectionRows({
  section,
  status,
  busy,
  confirm,
}: {
  section: Section;
  status: GmackoPortalStatus;
  busy: boolean;
  confirm: (change: Change) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { endpoint, gatekeeper } = status;
  const connection = section === "connections";
  const cloud = gatekeeper?.reviewRequired
    ? gt`Cloud calls are paused until the operator verifies the Gatekeeper release.`
    : gatekeeper?.reconnect
      ? gt`Open the portal to reconnect Gatekeeper.`
      : gatekeeper && !gatekeeper.connected
        ? gt`Open the portal to connect Gatekeeper.`
        : gt`Enabled cloud tools work even when your machines are offline.`;
  const description = {
    connections: cloud,
    environments: gt`Only approved T3 sessions with a live link can send work to these environments.`,
    grants: gt`Revoking a grant ends access for that client until it signs in again.`,
    activity: gt`Recent requests and decisions from the portal.`,
  };
  const empty = {
    connections: gt`No cloud connections available.`,
    environments: gt`No environments are registered for this account.`,
    grants: gt`No client grants to review.`,
    activity: gt`No recent activity.`,
  };
  const entries = connection
    ? status.connections
    : status.environments.map((entry) => ({ ...entry, tools: null }));
  const byId = new Map(status.connections.map((entry) => [entry.id, entry]));
  const canChange = connection ? status.canManageConnections : status.canManageEnvironments;
  const [query, setQuery] = useState("");
  const search = connection ? query.trim().toLowerCase() : "";
  const rows = entries.flatMap((entry) => {
    const { id, label, enabled, tools } = entry;
    const all = tools ? portalTools(status, { id, label, enabled, ...byId.get(id), tools }) : null;
    if (!search || `${label} ${id}`.toLowerCase().includes(search)) {
      return [{ ...entry, all, shown: all }];
    }
    const shown = all?.filter(({ name }) => name.toLowerCase().includes(search));
    return shown?.length ? [{ ...entry, all, shown }] : [];
  });
  return (
    <>
      <p className="text-muted-foreground">{description[section]}</p>
      {connection && status.connections.some(({ tools }) => tools.length > 0) ? (
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={gt`Search tools`}
          aria-label={gt`Search tools`}
        />
      ) : null}
      {search && rows.length === 0 ? (
        <p role="status" className="py-6 text-center text-muted-foreground">
          <T>No tools match your search.</T>
        </p>
      ) : status[section].length === 0 ? (
        <p className="py-6 text-center text-muted-foreground">{empty[section]}</p>
      ) : (
        <ul className="divide-y rounded-lg border px-3">
          {section === "activity"
            ? status.activity.map((event) => (
                <li
                  key={JSON.stringify(event)}
                  className="flex items-center justify-between gap-3 py-3"
                >
                  <div className="min-w-0 wrap-anywhere">
                    <p className="font-medium">{event.target}</p>
                    <p className="text-muted-foreground text-xs">
                      {event.action} ·{" "}
                      <time dateTime={event.at}>
                        {formatDateTimeTimestamp(event.at, timestampFormat)}
                      </time>
                    </p>
                  </div>
                  <span className="max-w-1/3 wrap-anywhere text-xs">{event.outcome}</span>
                </li>
              ))
            : section === "grants"
              ? status.grants.map((grant) => (
                  <li key={grant.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0 wrap-anywhere">
                      <p className="font-medium">{grant.clientId}</p>
                      <code className="text-muted-foreground text-xs">{grant.id}</code>
                    </div>
                    {grant.revoked ? (
                      <Badge variant="secondary">
                        <T>Revoked</T>
                      </Badge>
                    ) : status.canRevoke ? (
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() =>
                          confirm({
                            label: grant.clientId,
                            input: { endpoint, action: "revoke", id: grant.id },
                          })
                        }
                      >
                        <T>Revoke</T>
                      </Button>
                    ) : (
                      <Badge variant="success">
                        <T>Active</T>
                      </Badge>
                    )}
                  </li>
                ))
              : rows.map(({ id, label, enabled, all, shown }) => {
                  const waiting = all?.filter(
                    ({ availability }) => availability === "new" || availability === "changed",
                  ).length;
                  return (
                    <li key={id} className="py-3">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 wrap-anywhere">
                          <p className="font-medium">{label}</p>
                          <code className="text-muted-foreground text-xs">{id}</code>
                        </div>
                        {canChange ? (
                          <Switch
                            checked={enabled}
                            disabled={busy}
                            aria-label={label}
                            onCheckedChange={(next) => {
                              const entry = connection && next ? byId.get(id) : undefined;
                              const digests = entry && portalReadDigests(entry);
                              confirm({
                                label,
                                input: {
                                  endpoint,
                                  action: connection ? "connection" : "environment",
                                  id,
                                  enabled: next,
                                  ...(digests ? { digests } : {}),
                                },
                              });
                            }}
                          />
                        ) : (
                          <Badge variant={enabled ? "success" : "secondary"}>
                            {enabled ? gt`Enabled` : gt`Disabled`}
                          </Badge>
                        )}
                      </div>
                      {all && shown ? (
                        // A search opens every match.
                        <details className="mt-1 text-xs" open={search ? true : undefined}>
                          <summary className="cursor-pointer text-muted-foreground">
                            <T>Tools</T> ({all.length})
                            {waiting ? (
                              <Badge variant="warning" className="ml-1.5">
                                {gt`Waiting for review: ${{ count: waiting }}`}
                              </Badge>
                            ) : null}
                          </summary>
                          <ToolRows
                            endpoint={endpoint}
                            connectionId={id}
                            tools={shown}
                            busy={busy}
                            confirm={confirm}
                          />
                        </details>
                      ) : null}
                    </li>
                  );
                })}
        </ul>
      )}
    </>
  );
}

function ToolRows({
  endpoint,
  connectionId,
  tools,
  busy,
  confirm,
}: {
  endpoint: string;
  connectionId: string;
  tools: ReturnType<typeof portalTools>;
  busy: boolean;
  confirm: (change: Change) => void;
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
  return (
    <ul className="mt-1 divide-y">
      {tools.map((tool) => {
        const effect = tool.effect ? effects[tool.effect] : gt`Unreviewed effect`;
        const waiting = tool.availability === "new" || tool.availability === "changed";
        return (
          <li key={tool.name} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 wrap-anywhere">
              <code>{tool.name}</code>
              <p className="text-muted-foreground">
                {effect} ·{" "}
                <span className={waiting ? "text-warning-foreground" : undefined}>
                  {states[tool.availability]}
                </span>
              </p>
            </div>
            {tool.enabled === null ? null : (
              <Switch
                checked={tool.enabled}
                disabled={busy}
                aria-label={`${connectionId}.${tool.name}`}
                onCheckedChange={(next) =>
                  confirm({
                    label: `${connectionId}.${tool.name}`,
                    input: {
                      endpoint,
                      action: "tool",
                      id: connectionId,
                      tool: tool.name,
                      enabled: next,
                      ...(next && tool.digest ? { digest: tool.digest } : {}),
                    },
                    message: !next
                      ? gt`This hides the tool and blocks calls from all clients on this account.`
                      : tool.review === "changed"
                        ? gt`${{ effect }}. This tool changed since you turned it on. Authorized clients can use it when permissions allow.`
                        : gt`${{ effect }}. Authorized clients can use this tool when permissions allow.`,
                    risky: next && (tool.effect !== "read" || tool.review === "changed"),
                  })
                }
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ConfirmChange({
  change,
  cancel,
  apply,
}: {
  change: Change;
  cancel: () => void;
  apply: () => void;
}) {
  const gt = useGT();
  const { input, label } = change;
  const revoke = input.action === "revoke";
  const enable = !revoke && input.enabled;
  const title = revoke
    ? gt`Revoke access for ${{ label }}?`
    : enable
      ? gt`Enable ${{ label }}?`
      : gt`Disable ${{ label }}?`;
  const description = change.message
    ? change.message
    : revoke
      ? gt`This client will need to sign in again to use the portal.`
      : input.action === "environment"
        ? enable
          ? gt`Approved T3 sessions can route work here over a live link.`
          : gt`The portal will stop routing new work here.`
        : enable
          ? gt`Authorized clients will be able to call this account’s approved tools.`
          : gt`Authorized clients will lose access to this connection.`;
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" onClick={cancel}>
            <T>Cancel</T>
          </Button>
          <Button variant={enable && !change.risky ? "default" : "destructive"} onClick={apply}>
            {revoke ? gt`Revoke` : enable ? gt`Enable` : gt`Disable`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
