import { isClefAccountId, isClefApiToken } from "@t3tools/contracts/settings";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as ServerSettings from "./serverSettings.ts";

function credentials(accountId: string, token: string) {
  if (!isClefAccountId(accountId) || !isClefApiToken(token)) return undefined;
  return { accountId, token: Redacted.make(token) };
}

export const clefConfig = Effect.gen(function* () {
  const accountId = (yield* Config.String("T3CODE_CLEF_ACCOUNT_ID")).trim();
  const token = Redacted.value(yield* Config.Redacted("T3CODE_CLEF_API_TOKEN")).trim();
  return credentials(accountId, token);
}).pipe(Effect.orElseSucceed(() => undefined));

export const resolveClefConfig = Effect.fn("Clef.resolveConfig")(
  function* (settings: Option.Option<ServerSettings.ServerSettingsService["Service"]>) {
    if (Option.isSome(settings)) {
      const { accountId, apiToken } = (yield* settings.value.getSettings).clefCredentials;
      // A missing saved token must never route the conversation to a different account.
      if (accountId || apiToken) return credentials(accountId, apiToken);
    }
    return yield* clefConfig;
  },
  Effect.orElseSucceed(() => undefined),
);
