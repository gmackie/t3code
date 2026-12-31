import { type MessageId } from "@t3tools/contracts/baseSchemas";

import type { ComposerEditorHandle } from "../native/T3ComposerEditor.types";
import { getQueuedRunEdit } from "./queued-run-edit";

export async function submitComposer(
  threadKey: string,
  editor: ComposerEditorHandle | null,
  send: (isCurrent: () => boolean) => Promise<MessageId | null>,
  isActive: () => boolean,
): Promise<MessageId | null> {
  const edit = getQueuedRunEdit(threadKey);
  const isCurrent = () => isActive() && getQueuedRunEdit(threadKey) === edit;
  if ((await editor?.prepareForSubmit?.(isCurrent)) === false || !isCurrent()) return null;
  return send(isCurrent);
}
