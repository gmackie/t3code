import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type SuggestionTurn = Parameters<typeof offerablePromptSuggestion>[0];

export const PromptCandidates = Schema.Struct({ suggestions: Schema.Array(Schema.String) });
const decodeCandidates = Schema.decodeUnknownOption(Schema.fromJsonString(PromptCandidates));

export const CODEX_RANKED_PROMPT =
  'Predict five distinct, plausible next messages the user might send in this conversation, most likely first. Write each in the user’s voice in under 20 words. Do not use tools. Reply only with JSON {"suggestions":["..."]}. If there is no clear next step, return {"suggestions":[]}.';

export function parsePromptCandidates(text: string) {
  return Option.getOrUndefined(decodeCandidates(extractJsonObject(text)))?.suggestions ?? [];
}

export function suggestionContext(
  turn: Pick<SuggestionTurn, "message" | "inlineContextLength">,
  assistant: string,
) {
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
    const text = offerablePromptSuggestion(turn, raw);
    if (text === null || text.length > 500) continue;
    const key = candidateKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    usable.push(text);
    if (usable.length === 5) break;
  }
  return usable;
}
