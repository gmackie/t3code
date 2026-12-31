import {
  GMACKO_SERVER,
  GMACKO_PORTAL_NAME,
  gmackoPortalConfig,
  gmackoPortalConnection,
  gmackoPortalOrigin,
} from "@t3tools/client-runtime/gmacko-portal";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type McpServerConfig } from "@t3tools/contracts/agentTools";
import { type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { CloudIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { GmackoRelease } from "./GmackoRelease";
import { GmackoPortalManager } from "./GmackoPortalManager";
import { McpOAuthSignIn } from "./McpOAuthSignIn";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function GmackoPortalSettings({
  environmentId,
  config,
  canManage,
  canEdit,
  lockedReason,
  portalOnly,
  portalOnlyLockedReason,
}: {
  readonly environmentId: EnvironmentId;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly portalOnly: boolean;
  readonly portalOnlyLockedReason: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const portal = gmackoPortalConnection(config);
  const [dialog, setDialog] = useState<"add" | "remove" | "edit" | null>(null);
  const [saving, setSaving] = useState(false);
  const status = useEnvironmentQuery(
    serverEnvironment.mcpOAuthStatus({ environmentId, input: {} }),
    m,
  );
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const disabled = !canEdit || lockedReason !== undefined || saving;
  const portalOnlyDisabled = !canEdit || portalOnlyLockedReason !== undefined || saving;
  const persist = async (patch: ServerSettingsPatch) => {
    if (patch.mcpServers ? disabled : portalOnlyDisabled) return;
    setSaving(true);
    const result = await save({ environmentId, input: { patch } });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Tools not saved`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    if (patch.mcpServers) {
      setDialog(null);
      status.refresh();
    }
  };
  const update = (next: McpServerConfig | null) =>
    persist({ mcpServers: { [GMACKO_SERVER]: next } });
  const grant = status.data?.[GMACKO_SERVER];
  const editable = portal && grant?.status === "signed-out";
  const conflict = config !== undefined && !portal;
  const portalOnlyLabel = gt`Use only the portal and local T3 tools`;
  if (!canManage && !portal && !portalOnly) return null;
  return (
    <SettingsSection
      id={portalOnly ? "mcp-servers" : undefined}
      title={GMACKO_PORTAL_NAME}
      icon={<CloudIcon aria-hidden className="size-4" />}
      headerAction={
        portal ? (
          <div className="flex flex-wrap justify-end gap-2">
            {portal.enabled && canManage && grant?.status === "connected" ? (
              <GmackoPortalManager
                key={JSON.stringify([environmentId, portal.origin])}
                environmentId={environmentId}
                endpoint={portal.origin + "/mcp"}
              />
            ) : null}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void ensureLocalApi().shell.openExternal(portal.origin + "/")}
            >
              <T>Open portal</T>
              <ExternalLinkIcon aria-hidden />
            </Button>
          </div>
        ) : null
      }
    >
      <SettingsRow
        title={portal ? <span className="break-all">{portal.origin}</span> : gt`Cloud connections`}
        description={
          conflict
            ? gt`A server named gmacko already exists. Choose a different name for that server before adding the portal.`
            : portal
              ? gt`Cloud tools stay available when this machine is offline. Local tools and credentials stay here.`
              : gt`A separate portal on a machine overrides the shared sign-in, even when turned off.`
        }
        status={portal && status.error ? <span role="alert">{status.error}</span> : undefined}
        control={
          portal && config ? (
            <div className="flex flex-wrap items-center gap-2">
              {portal.enabled || grant?.status === "connected" ? (
                <McpOAuthSignIn
                  environmentId={environmentId}
                  projectId={null}
                  server={GMACKO_SERVER}
                  status={grant}
                  canManage={canManage}
                  onChanged={status.refresh}
                />
              ) : null}
              {canManage ? (
                <ManagedControl reason={lockedReason}>
                  <span className="flex items-center gap-2">
                    {editable ? (
                      <Button
                        variant="ghost-muted"
                        size="xs"
                        disabled={disabled}
                        onClick={() => setDialog("edit")}
                      >
                        <T>Edit</T>
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost-muted"
                      size="xs"
                      disabled={disabled}
                      onClick={() => setDialog("remove")}
                    >
                      <T>Remove</T>
                    </Button>
                    <Switch
                      checked={portal.enabled}
                      aria-label={gt`Enable Gmacko Portal MCP`}
                      disabled={disabled}
                      onCheckedChange={(enabled) => void update({ ...config, enabled })}
                    />
                  </span>
                </ManagedControl>
              ) : null}
            </div>
          ) : canManage ? (
            <ManagedControl reason={lockedReason}>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || conflict}
                onClick={() => setDialog("add")}
              >
                <T>Add portal</T>
              </Button>
            </ManagedControl>
          ) : null
        }
      />
      {canManage ? (
        <GmackoRelease
          key={JSON.stringify([environmentId, portal])}
          environmentId={environmentId}
          available={!config || (portal?.enabled === true && grant?.status === "connected")}
        />
      ) : null}
      {portal || portalOnly ? (
        <SettingsRow
          title={portalOnlyLabel}
          description={
            portalOnly &&
            portal &&
            (!portal.enabled || grant?.status === "signed-out" || grant?.status === "needs-auth")
              ? gt`Only local T3 tools are available. Connect the portal for cloud tools or turn this off to restore other servers.`
              : gt`Agents use t3code-gmacko, plus Agent browser tabs when it's on. Other servers and credentials stay saved.`
          }
          managed={portalOnlyLockedReason}
          control={
            <Switch
              checked={portalOnly}
              aria-label={portalOnlyLabel}
              disabled={portalOnlyDisabled}
              onCheckedChange={(gmackoPortalOnly) => void persist({ gmackoPortalOnly })}
            />
          }
        />
      ) : null}
      {(dialog === "add" && config === undefined) || (dialog === "edit" && editable) ? (
        <PortalDialog
          initial={portal}
          disabled={disabled}
          saving={saving}
          onClose={() => setDialog(null)}
          onAdd={update}
        />
      ) : null}
      {dialog === "remove" && portal ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !saving) setDialog(null);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                <T>Remove Gmacko Portal MCP?</T>
              </DialogTitle>
              <DialogDescription>
                {gt`This removes the separate sign-in. A linked machine will use the shared portal if connected.`}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={saving} onClick={() => setDialog(null)}>
                <T>Cancel</T>
              </Button>
              <Button variant="destructive" disabled={disabled} onClick={() => void update(null)}>
                <T>Remove</T>
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </SettingsSection>
  );
}

function PortalDialog({
  initial,
  onAdd,
  onClose,
  disabled,
  saving,
}: {
  readonly initial: ReturnType<typeof gmackoPortalConnection>;
  readonly onAdd: (config: McpServerConfig) => Promise<void>;
  readonly onClose: () => void;
  readonly disabled: boolean;
  readonly saving: boolean;
}) {
  const id = useId();
  const [address, setAddress] = useState(initial?.origin ?? "");
  const [client, setClient] = useState(initial?.clientId ?? "");
  const [manage, setManage] = useState(initial?.scopes.includes("portal:manage") ?? false);
  const [fleet, setFleet] = useState(initial?.scopes.includes("fleet:read") ?? false);
  const [orchestrate, setOrchestrate] = useState(initial?.scopes.includes("fleet:manage") ?? false);
  const origin = gmackoPortalOrigin(address);
  const invalid = address.trim() !== "" && !origin;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {initial ? <T>Edit Gmacko Portal MCP</T> : <T>Add Gmacko Portal MCP</T>}
          </DialogTitle>
          <DialogDescription>
            <T>
              Sign in after saving to let agents on this environment find and call your cloud tools.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={id}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!origin || disabled) return;
              void onAdd(
                gmackoPortalConfig(
                  { origin, clientId: client, manage, fleet, orchestrate },
                  initial?.enabled,
                ),
              );
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={id + "-url"}>
                <T>Portal URL</T>
              </Label>
              <Input
                id={id + "-url"}
                autoFocus
                type="url"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={invalid}
                value={address}
                onChange={(event) => setAddress(event.target.value)}
              />
              {invalid ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  <T>
                    Enter an HTTPS origin or its /mcp endpoint without credentials or query
                    parameters.
                  </T>
                </p>
              ) : origin ? (
                <code className="break-all text-xs text-muted-foreground">{origin}/mcp</code>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={id + "-client"}>
                <T>OAuth client ID (optional)</T>
              </Label>
              <Input
                id={id + "-client"}
                autoComplete="off"
                spellCheck={false}
                value={client}
                onChange={(event) => setClient(event.target.value)}
              />
            </div>
            <fieldset className="grid gap-2.5" disabled={saving}>
              <legend className="mb-2 text-xs font-medium text-muted-foreground">
                <T>Additional permissions</T>
              </legend>
              <Label>
                <Checkbox checked={manage} onCheckedChange={setManage} />
                <T>Manage portal connections</T>
              </Label>
              <Label>
                <Checkbox
                  checked={fleet}
                  onCheckedChange={(checked) => {
                    setFleet(checked);
                    if (!checked) setOrchestrate(false);
                  }}
                />
                <T>View environments</T>
              </Label>
              <Label>
                <Checkbox
                  checked={orchestrate}
                  disabled={!fleet}
                  onCheckedChange={setOrchestrate}
                />
                <T>Orchestrate work across environments</T>
              </Label>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={id} disabled={!origin || disabled}>
            {initial ? <T>Save</T> : <T>Add portal</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
