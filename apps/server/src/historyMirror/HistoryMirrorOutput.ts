import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  HISTORY_BLOB_MAX_CHARS,
  type HistoryMirrorRecordKind,
} from "@t3tools/contracts/historyMirror";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";

import { resolveAttachmentPath } from "../attachmentStore.ts";

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encode = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const attachmentOf = Schema.decodeUnknownOption(ChatAttachment);

export function preview(kind: HistoryMirrorRecordKind, content: string, inline: boolean) {
  const decoded = decode(content);
  if (Option.isNone(decoded)) return { content, hasBlob: false };
  const row = { ...decoded.value };
  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  const output: Record<string, unknown> = {};
  if (
    kind === "turn-item" &&
    !inline &&
    (row.type === "command_execution" || row.type === "dynamic_tool") &&
    row.output !== undefined
  ) {
    output.output = row.output;
    delete row.output;
    row.outputOmitted = true;
  }
  if (kind === "checkpoint" && row.diff !== undefined) {
    output.diff = row.diff;
    delete row.diff;
    row.diffOmitted = true;
  }
  const turn =
    kind === "checkpoint" &&
    row.status === "ready" &&
    row.conversationOnly !== true &&
    typeof row.appRunOrdinal === "number" &&
    row.appRunOrdinal > 0 &&
    row.runId &&
    output.diff === undefined
      ? row.appRunOrdinal
      : undefined;
  const hasBlob = attachments.length > 0 || Object.keys(output).length > 0 || turn !== undefined;
  return {
    content: hasBlob ? encode(row) : content,
    hasBlob,
    turn,
    output,
    attachments,
    runId: typeof row.runId === "string" ? row.runId : undefined,
    rolledBack: kind === "run" && row.status === "rolled_back",
  };
}

export const capture = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  attachmentsDir: string,
  row: ReturnType<typeof preview>,
) {
  const attachments: Array<{ id: string; data: string }> = [];
  let total = 0;
  for (const raw of row.attachments ?? []) {
    const attachment = attachmentOf(raw);
    if (Option.isNone(attachment)) return "missing" as const;
    const path = resolveAttachmentPath({ attachmentsDir, attachment: attachment.value });
    if (!path) return "missing" as const;
    total += attachment.value.sizeBytes;
    if (total > HISTORY_BLOB_MAX_CHARS / 2) return "quota" as const;
    const info = yield* fs.stat(path).pipe(Effect.option);
    if (Option.isNone(info) || Number(info.value.size) !== attachment.value.sizeBytes)
      return "missing" as const;
    const bytes = yield* fs.readFile(path).pipe(Effect.option);
    if (Option.isNone(bytes)) return "missing" as const;
    attachments.push({ id: attachment.value.id, data: Base64.encode(bytes.value) });
  }
  const content = encode({ ...row.output, ...(attachments.length ? { attachments } : {}) });
  if (((new TextEncoder().encode(content).length + 28) * 4) / 3 > HISTORY_BLOB_MAX_CHARS)
    return "quota" as const;
  return { content };
});
