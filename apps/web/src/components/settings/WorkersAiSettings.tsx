import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { clefRankingSettings, isClefAccountId, isClefApiToken } from "@t3tools/contracts/settings";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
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
import { SecretInput } from "./SecretInput";
import { useSettingsControlLock } from "./settingsLayout";

export function WorkersAiSettings({
  environmentId,
  label,
  config,
}: {
  environmentId: EnvironmentId;
  label: string;
  config: EnvironmentServerConfig;
}) {
  const gt = useGT();
  const id = useId();
  const {
    settings,
    environment: { capabilities },
  } = config;
  const { saved, fromEnv, supportsSetup, removePatch } = clefRankingSettings(
    settings,
    capabilities,
  );
  const removeLocked =
    removePatch.clefRankingEnabled !== undefined &&
    isManagedSettingPath(config.managedPolicy, "clefRankingEnabled");
  const { writable, reason } = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ["clefCredentials"],
  });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<{ accountId: string; apiToken: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [failed, setFailed] = useState(false);
  const accountId = draft?.accountId.trim() ?? "";
  const apiToken = draft?.apiToken.trim() ?? "";
  const validAccount = isClefAccountId(accountId);
  const validToken = isClefApiToken(apiToken);
  const canEdit = supportsSetup && writable;
  const action = saved || fromEnv ? gt`Manage Workers AI` : gt`Set up Workers AI`;

  const save = async () => {
    if (!canEdit || busy || (remove ? removeLocked : !validAccount || !validToken)) return;
    setBusy(true);
    setFailed(false);
    // Never fan the token out through the multi-environment settings writer.
    const result = await update({
      environmentId,
      input: {
        patch: remove ? removePatch : { clefCredentials: { accountId, apiToken } },
      },
    });
    setBusy(false);
    if (result._tag === "Success") setDraft(null);
    else setFailed(true);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs">
        <span className="truncate font-medium">{label}</span>
        <span className="text-muted-foreground">
          {saved
            ? gt`API token saved`
            : fromEnv
              ? gt`Using server environment variables`
              : !supportsSetup
                ? gt`Update this server to configure Workers AI here.`
                : gt`Add your Cloudflare account ID and API token.`}
        </span>
      </div>
      {supportsSetup && (
        <Button
          size="xs"
          variant="outline"
          disabled={!canEdit}
          title={reason}
          onClick={() => {
            setFailed(false);
            setRemove(false);
            setDraft({ accountId: settings.clefCredentials.accountId, apiToken: "" });
          }}
        >
          {action}
        </Button>
      )}
      {draft && canEdit && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDraft(null);
          }}
        >
          <DialogPopup className="max-w-md" showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>
                {remove
                  ? gt`Remove Workers AI credentials from ${{ environment: label }}?`
                  : action}
              </DialogTitle>
              <DialogDescription>
                {remove
                  ? fromEnv
                    ? gt`Ranking will use the server’s environment variables.`
                    : gt`This turns off ranking for everyone on this server.`
                  : gt`These credentials are shared by everyone using ${{ environment: label }}. Use a Cloudflare API token with Workers AI access for this account.`}
              </DialogDescription>
            </DialogHeader>
            {!remove && (
              <DialogPanel>
                <form
                  id={id}
                  className="grid gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save();
                  }}
                >
                  <div className="grid gap-1.5">
                    <Label htmlFor={id + "-account"}>
                      <T>Cloudflare account ID</T>
                    </Label>
                    <Input
                      id={id + "-account"}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={gt`32 hexadecimal characters`}
                      value={draft.accountId}
                      disabled={busy}
                      onChange={(event) => setDraft({ ...draft, accountId: event.target.value })}
                    />
                    {draft.accountId && !validAccount && (
                      <p role="alert" className="text-xs text-destructive">
                        <T>Enter a 32-character hexadecimal account ID.</T>
                      </p>
                    )}
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={id + "-token"}>
                      <T>Cloudflare API token</T>
                    </Label>
                    <SecretInput
                      id={id + "-token"}
                      configured={saved}
                      value={draft.apiToken}
                      disabled={busy}
                      onChange={(event) => setDraft({ ...draft, apiToken: event.target.value })}
                    />
                    {draft.apiToken && !validToken && (
                      <p role="alert" className="text-xs text-destructive">
                        <T>Enter a valid API token.</T>
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                    <InlineButton
                      render={
                        <a
                          href="https://dash.cloudflare.com/profile/api-tokens"
                          target="_blank"
                          rel="noreferrer noopener"
                        />
                      }
                    >
                      <T>Create a token</T>
                      <ExternalLinkIcon aria-hidden className="size-3" />
                    </InlineButton>
                    <InlineButton
                      render={
                        <a
                          href="https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/"
                          target="_blank"
                          rel="noreferrer noopener"
                        />
                      }
                    >
                      <T>Find account ID</T>
                      <ExternalLinkIcon aria-hidden className="size-3" />
                    </InlineButton>
                  </div>
                </form>
              </DialogPanel>
            )}
            {failed && (
              <p className="px-6 text-sm text-destructive" role="alert">
                <T>Couldn’t save this change. Check your connection and try again.</T>
              </p>
            )}
            <DialogFooter>
              {saved && !remove && (
                <div className="sm:mr-auto">
                  <Button
                    size="sm"
                    variant="ghost-destructive"
                    disabled={busy || removeLocked}
                    onClick={() => {
                      setRemove(true);
                      setFailed(false);
                    }}
                  >
                    <T>Remove…</T>
                  </Button>
                </div>
              )}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(null)}>
                <T>Cancel</T>
              </Button>
              {remove ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || removeLocked}
                  onClick={() => void save()}
                >
                  <T>Remove</T>
                </Button>
              ) : (
                <Button
                  type="submit"
                  form={id}
                  size="sm"
                  disabled={busy || !validAccount || !validToken}
                >
                  {saved ? gt`Replace` : gt`Save`}
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
