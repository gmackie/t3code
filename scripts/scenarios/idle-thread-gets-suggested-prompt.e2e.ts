// oxlint-disable effecttsgo/node-builtin-import -- The scenario supplies a local text generation model.
import * as NodeHttp from "node:http";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const SUGGESTION = "Add a regression test for the fix";

test(
  "Opening an idle thread its agent left without a suggestion shows a generated one",
  WEB,
  async ({ t3, app, screen }) => {
    const generatorId = ProviderInstanceId.make("scenario-text-model");
    let predictions = 0;
    const model = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const predicts = body.includes("Predict the next message the human will send");
        if (predicts) predictions += 1;
        const content = JSON.stringify(
          predicts ? { suggestion: SUGGESTION } : { title: "Idle thread" },
        );
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
      });
    });
    const updateSettings = (
      patch: Parameters<
        Effect.Success<ReturnType<typeof rpcClient>>["server.updateSettings"]
      >[0]["patch"],
    ) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          return yield* client["server.updateSettings"]({ patch });
        }).pipe(Effect.scoped),
      );

    try {
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      const address = model.address();
      if (address === null || typeof address === "string") throw new Error("No fixture port");
      await updateSettings({
        promptSuggestionsEnabled: true,
        textGenerators: {
          [generatorId]: {
            kind: "openaiCompatible",
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            apiKey: "scenario",
            enabled: true,
          },
        },
        textGenerationModelSelection: { instanceId: generatorId, model: "scenario" },
      });
      const project = await t3.project("demo");
      const thread = await t3.thread({ project, title: "Idle thread", messages: ["Fix the bug"] });
      expect(predictions, "A thread nobody opened costs nothing").toBe(0);

      await t3.open(thread);
      const accept = screen.getByRole("button", "Use suggested prompt", { exact: true });
      try {
        await expect(accept).toBeVisible({ timeout: 45_000 });
      } finally {
        await app.screenshot("idle-thread-composer");
      }
      await accept.tap();
      await expect(screen.getByRole("textbox").first()).toHaveText(SUGGESTION);
      await app.open("/");
      await t3.open(thread);
      await accept.waitFor({ state: "hidden" });
      expect(predictions, "Reopening reuses the prediction").toBe(1);
    } finally {
      await updateSettings({ textGenerators: { [generatorId]: null } });
      model.close();
      model.closeAllConnections();
    }
  },
);
