import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const clefConfig = Effect.gen(function* () {
  const accountId = (yield* Config.String("T3CODE_CLEF_ACCOUNT_ID")).trim();
  const token = Redacted.value(yield* Config.Redacted("T3CODE_CLEF_API_TOKEN")).trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !/^\S+$/.test(token)) return undefined;
  return { accountId, token: Redacted.make(token) };
}).pipe(Effect.orElseSucceed(() => undefined));
