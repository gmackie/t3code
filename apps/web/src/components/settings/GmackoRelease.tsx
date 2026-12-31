import { useAtomValue } from "@effect/atom-react";
import { releasePresentation, releaseTrackers } from "@t3tools/client-runtime/gmacko-portal";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { useId, useState, useSyncExternalStore } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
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
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

const releaseTracker = releaseTrackers(async (environmentId, input) => {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.gmackoRelease,
    { environmentId, input },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? { value: result.value }
    : { error: squashAtomCommandFailure(result) };
});

/**
 * Hidden, like relay access, while the machine has no relay set up or its Portal can't be used.
 * A warning stays either way, because the request may have been sent.
 */
export function GmackoRelease({
  environmentId,
  available,
}: {
  readonly environmentId: EnvironmentId;
  readonly available: boolean;
}) {
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(environmentId));
  const relay = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const environment = useEnvironment(environmentId);
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const tracker = releaseTracker(environmentId);
  const ui = releasePresentation(useSyncExternalStore(tracker.subscribe, tracker.snapshot), m);
  const connected = environment?.connection.phase === "connected";
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  if (!allowed || !environment) return null;
  if (!ui.warning && !open && !(available && setUp && connected)) return null;
  const title = gt`Relay release`;
  return (
    <SettingsRow
      title={title}
      description={gt`Inspect a release plan or follow a Runway operation.`}
      status={
        ui.warning ? (
          <span className="whitespace-pre-line text-destructive-foreground">{ui.notice}</span>
        ) : undefined
      }
      control={
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger
            render={<Button variant="outline" size="sm" />}
          >{gt`Look up release`}</DialogTrigger>
          {open ? (
            <ReleaseDialog
              environmentId={environmentId}
              machine={environment.label}
              close={() => setOpen(false)}
            />
          ) : null}
        </Dialog>
      }
    />
  );
}

/** It takes the place of "Request review", so a second click meant for that can land here. */
function SendButton({
  children,
  onSend,
}: {
  readonly children: string;
  readonly onSend: () => void;
}) {
  const [shownAt] = useState(() => Date.now());
  return (
    <Button
      onClick={(event) => {
        if (event.detail < 2 && Date.now() - shownAt >= 600) onSend();
      }}
    >
      {children}
    </Button>
  );
}

function ReleaseDialog({
  environmentId,
  machine,
  close,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [text, setText] = useState("");
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const tracker = releaseTracker(environmentId);
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  const ui = releasePresentation(state, m);
  async function send() {
    await tracker.confirm();
    const sent = releasePresentation(tracker.snapshot(), m);
    // Losing the connection closes this dialog, so the warning can't only be in here.
    if (sent.warning) {
      const toast = toastManager.add({
        type: "warning",
        title: `${sent.title} · ${machine}`,
        description: sent.notice,
        timeout: 0,
      });
      const stop = tracker.subscribe(() => {
        if (releasePresentation(tracker.snapshot(), m).warning) return;
        stop();
        toastManager.close(toast);
      });
    }
  }
  return (
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>
          {ui.title} · {machine}
        </DialogTitle>
        <DialogDescription>{ui.target}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {/* Mounted before its text changes: a region added together with its text stays silent. */}
        <p role="status" className="sr-only">
          {ui.announcement}
        </p>
        <div className="space-y-4 text-sm" aria-busy={ui.busy}>
          {state.operationId ? (
            <div className="space-y-1">
              <p className="text-muted-foreground">{ui.operation}</p>
              <code className="select-text break-all text-xs">{state.operationId}</code>
            </div>
          ) : (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                void tracker.lookup(text);
              }}
            >
              <Label htmlFor={id}>{ui.input}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id={id}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={128}
                  value={text}
                  disabled={ui.busy}
                  onChange={(event) => setText(event.target.value)}
                />
                <Button type="submit" disabled={!text.trim() || ui.busy}>
                  {ui.lookup}
                </Button>
              </div>
            </form>
          )}
          {ui.notice ? (
            <p
              className={
                ui.warning
                  ? "whitespace-pre-line text-destructive-foreground"
                  : "whitespace-pre-line text-muted-foreground"
              }
            >
              {ui.notice}
            </p>
          ) : null}
          {ui.confirm ? (
            <section
              id={`${id}-confirm`}
              className="space-y-3 rounded-lg bg-muted p-3"
              aria-label={ui.confirm.title}
            >
              <p className="font-medium">{ui.confirm.title}</p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
                {ui.confirm.rows.map(([label, value]) => (
                  <div className="contents" key={label}>
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="select-text wrap-anywhere">{value}</dd>
                  </div>
                ))}
              </dl>
              <p className="text-muted-foreground">{ui.confirm.note}</p>
            </section>
          ) : null}
          {ui.rows.length ? (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              {ui.rows.map(([label, value]) => (
                <div className="contents" key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="select-text wrap-anywhere">{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {ui.review ? (
            <div className="space-y-2 rounded-lg bg-muted p-3">
              <p className="text-muted-foreground">{ui.review.label}</p>
              <code className="block select-text break-all text-xs">{ui.review.id}</code>
              <p>{ui.review.help}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void tracker.copyReviewId((id) => copyToClipboard(id, undefined))}
              >
                {isCopied ? gt`Copied` : ui.copy}
              </Button>
            </div>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        {ui.another ? (
          <Button variant="ghost" onClick={tracker.reset}>
            {ui.another}
          </Button>
        ) : null}
        {ui.confirm ? (
          <Button
            key="cancel"
            autoFocus
            variant="outline"
            aria-describedby={`${id}-confirm`}
            onClick={tracker.cancel}
          >
            {ui.confirm.cancel}
          </Button>
        ) : (
          <Button variant="outline" onClick={close}>{gt`Close`}</Button>
        )}
        {ui.confirm ? (
          <SendButton onSend={() => void send()}>{ui.confirm.send}</SendButton>
        ) : state.operationId ? (
          <Button variant="secondary" disabled={ui.busy} onClick={() => void tracker.refresh()}>
            {ui.refresh}
          </Button>
        ) : null}
        {ui.canRequest ? (
          <Button onClick={() => void tracker.request()}>{ui.request}</Button>
        ) : null}
      </DialogFooter>
    </DialogPopup>
  );
}
