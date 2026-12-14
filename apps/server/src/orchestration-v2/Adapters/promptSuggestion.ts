import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type SuggestionTurn = Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength">;

export const PromptCandidates = Schema.Struct({ suggestions: Schema.Array(Schema.String) });
const decodeCandidates = Schema.decodeUnknownOption(Schema.fromJsonString(PromptCandidates));

export const CODEX_RANKED_PROMPT =
  'Predict five distinct, plausible next messages the user might send in this conversation, most likely first. Write each in the user’s voice in under 20 words. Do not use tools. Reply only with JSON {"suggestions":["..."]}. If there is no clear next step, return {"suggestions":[]}.';

export function parsePromptCandidates(text: string) {
  return Option.getOrUndefined(decodeCandidates(extractJsonObject(text)))?.suggestions ?? [];
}

// Server-generated wakes can contain hidden task results in place of a user message.
export function canRankPrompt(turn: SuggestionTurn) {
  return turn.message.createdBy === "user" && turn.message.scheduledTaskId === undefined;
}

export function suggestionContext(turn: SuggestionTurn, assistant: string) {
  return {
    user: turn.message.text.slice(turn.inlineContextLength).trim().slice(-2000).toWellFormed(),
    assistant: assistant.slice(-4000).toWellFormed(),
  };
}

const candidateKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

export function usablePromptCandidates(turn: SuggestionTurn, candidates: readonly string[]) {
  const seen = new Set<string>();
  // Accepting a suggestion inserts only text, so repeating this prompt drops its attachments.
  if (turn.message.attachments.length > 0) {
    seen.add(candidateKey(turn.message.text.slice(turn.inlineContextLength)));
  }
  const usable: string[] = [];
  for (const raw of candidates) {
    const text = raw.trim();
    const key = candidateKey(text);
    // Delegated completion wakes arrive as user input, so samples can imitate one.
    if (!text || text.length > 500 || key.startsWith("delegated task") || seen.has(key)) continue;
    seen.add(key);
    usable.push(text);
    if (usable.length === 5) break;
  }
  return usable;
}
