import { UnityCommandRequest } from "@t3tools/contracts/unityCommand";
import { UnityHookRequest } from "@t3tools/contracts/unityHooks";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as UnityHooks from "../game/UnityHooks.ts";
import * as ProcessRunner from "../processRunner.ts";

const unityHooksLayer = UnityHooks.layer.pipe(
  Layer.provide(Layer.mergeAll(ProcessRunner.layer, NodeCrypto.layer)),
);

const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(UnityHookRequest));

export const unityCommand = Command.make("unity-hooks", {
  request: Argument.String("request-json"),
}).pipe(
  Command.withDescription(
    "Invoke Unity gameplay hooks using the same typed service as the unity_hooks MCP tool. Pass a UnityHookRequest JSON object with an explicit Editor project path or Player port file.",
  ),
  Command.withHandler(({ request }) =>
    Effect.gen(function* () {
      const hooks = yield* UnityHooks.UnityHooks;
      const result = yield* hooks.execute(yield* decodeRequest(request));
      yield* Console.log(yield* encodeJsonValue(result));
    }).pipe(Effect.provide(unityHooksLayer)),
  ),
);

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(UnityCommandRequest));
export const unityJobsCommand = Command.make("unity-command", {
  request: Argument.String("request-json"),
}).pipe(
  Command.withDescription(
    "Discover Unity commands, submit detached jobs, inspect status and request cancellation through the unity_command service.",
  ),
  Command.withHandler(({ request }) =>
    Effect.gen(function* () {
      const unity = yield* UnityHooks.UnityHooks;
      yield* Console.log(
        yield* encodeJsonValue(yield* unity.command(yield* decodeCommand(request))),
      );
    }).pipe(Effect.provide(unityHooksLayer)),
  ),
);
