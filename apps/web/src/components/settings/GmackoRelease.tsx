import { useAtomValue } from "@effect/atom-react";
import { createReleaseTracker, releasePresentation } from "@t3tools/client-runtime/gmacko-portal";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useId, useState, useSyncExternalStore } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { SettingsRow } from "./settingsLayout";

/** Hidden, like relay access, while the machine has no relay set up. */
export function GmackoRelease({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const allowed = useAtomValue(serverEnvironment.gmackoRelease.permissionAtom(environmentId));
  const relay = useAtomValue(serverEnvironment.relayEnrollment({ environmentId, input: {} }));
  const environment = useEnvironment(environmentId);
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const connected = environment?.connection.phase === "connected";
  const setUp = AsyncResult.getOrElse(relay, () => null) !== null;
  if (!allowed || !setUp || !environment || (!connected && !open)) return null;
  const title = gt`Relay release`;
  return (
    <SettingsRow
      title={title}
      description={gt`Inspect a release plan or follow a Runway operation.`}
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
  const command = useAtomCommand(serverEnvironment.gmackoRelease, { reportFailure: false });
  const [tracker] = useState(() =>
    createReleaseTracker(async (input) => {
      const result = await command({ environmentId, input });
      return result._tag === "Success"
        ? { value: result.value }
        : { error: squashAtomCommandFailure(result) };
    }),
  );
  const state = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  const ui = releasePresentation(state, m);
  return (
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>
          {ui.title} · {machine}
        </DialogTitle>
        <DialogDescription>{ui.target}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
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
            <p role="status" className="text-muted-foreground">
              {ui.notice}
            </p>
          ) : null}
          {ui.confirm ? (
            <section className="space-y-3 rounded-lg bg-muted p-3" aria-label={ui.confirm.title}>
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
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2" aria-live="polite">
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
        {ui.confirm ? (
          <Button key="cancel" autoFocus variant="outline" onClick={tracker.cancel}>
            {ui.confirm.cancel}
          </Button>
        ) : (
          <Button variant="outline" onClick={close}>{gt`Close`}</Button>
        )}
        {ui.confirm ? (
          <Button onClick={() => void tracker.confirm()}>{ui.confirm.send}</Button>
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
