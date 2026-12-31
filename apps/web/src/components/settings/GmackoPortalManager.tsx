import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, GmackoPortalInput, GmackoPortalStatus } from "@t3tools/contracts";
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
import { Switch } from "../ui/switch";

type Change = { input: Exclude<GmackoPortalInput, { action: "status" }>; label: string };
type Section = "connections" | "environments" | "grants" | "activity";
type View = GmackoPortalStatus | { pending: "read" | "write" } | "read-error" | "write-error";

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

  const run = async (input: GmackoPortalInput) => {
    if (busy) return;
    const read = input.action === "status";
    setPending(null);
    const request = { pending: read ? "read" : "write" } as const;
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
  const status = typeof view === "object" && !busy ? view : null;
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
            {status ? <SectionRows section={section} status={status} confirm={setPending} /> : null}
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
  confirm,
}: {
  section: Section;
  status: GmackoPortalStatus;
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
  return (
    <>
      <p className="text-muted-foreground">{description[section]}</p>
      {status[section].length === 0 ? (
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
              : entries.map(({ id, label, enabled, tools }) => (
                  <li key={id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0 wrap-anywhere">
                      <p className="font-medium">{label}</p>
                      <code className="text-muted-foreground text-xs">{id}</code>
                      {tools ? (
                        <details className="mt-1 text-xs">
                          <summary className="cursor-pointer text-muted-foreground">
                            <T>Tools</T> ({tools.length})
                          </summary>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {portalTools(status, {
                              id,
                              label,
                              enabled,
                              ...byId.get(id),
                              tools,
                            }).map(({ name, availability }) => (
                              <code key={name} className="rounded bg-muted px-1.5 py-0.5">
                                {name}
                                {availability === "new" ? (
                                  <Badge variant="warning" className="ml-1.5">
                                    <T>New, waiting for review</T>
                                  </Badge>
                                ) : availability === "changed" ? (
                                  <Badge variant="warning" className="ml-1.5">
                                    <T>Changed, waiting for review</T>
                                  </Badge>
                                ) : null}
                              </code>
                            ))}
                          </div>
                        </details>
                      ) : null}
                    </div>
                    {canChange ? (
                      <Switch
                        checked={enabled}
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
                  </li>
                ))}
        </ul>
      )}
    </>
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
  const description = revoke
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
          <Button variant={enable ? "default" : "destructive"} onClick={apply}>
            {revoke ? gt`Revoke` : enable ? gt`Enable` : gt`Disable`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
