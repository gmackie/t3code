import { bobOperationSchemas } from "@t3tools/contracts/bobContract";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { BobCoordinationError } from "@t3tools/contracts/bobCoordination";
import * as Schema from "effect/Schema";
import { requireEnvironmentScope } from "../auth/http.ts";
import * as ExecutionAdmission from "./ExecutionAdmission.ts";
import * as BobCoordination from "./BobCoordination.ts";

const isBobCoordinationError = Schema.is(BobCoordinationError);
const invalidJson = BobCoordination.mapBobError({
  code: "InvalidRequest",
  status: 400,
  message: "Invalid JSON body.",
});

const isEnvironmentScopeRequiredError = Schema.is(EnvironmentScopeRequiredError);
const decodeCapabilitiesInput = Schema.decodeEffect(
  bobOperationSchemas.get("GetCapabilities")!.input,
  { onExcessProperty: "error" },
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "execution",
  Effect.fnUntraced(function* (handlers) {
    const admission = yield* ExecutionAdmission.ExecutionAdmission;
    const headers = { "cache-control": "no-store", "x-bob-store-id": admission.storeId };
    const readBody = (request: HttpServerRequest.HttpServerRequest) => {
      const expected = request.headers["x-bob-store-id"];
      if (expected !== undefined && expected !== admission.storeId)
        return Effect.fail(
          new BobCoordinationError({
            status: 409,
            code: "StoreMismatch",
            message: "The execution store has changed.",
          }),
        );
      return request.json.pipe(Effect.mapError(invalidJson));
    };
    const respond = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.match({
          onSuccess: (value) =>
            HttpServerResponse.jsonUnsafe(value, {
              status: 200,
              headers,
            }),
          onFailure: (error) => {
            const problem = isBobCoordinationError(error)
              ? error
              : isEnvironmentScopeRequiredError(error)
                ? { status: 403, code: "Forbidden", message: "Execution scope is required." }
                : {
                    status: 500,
                    code: "InternalError",
                    message: "Execution request could not be confirmed.",
                  };
            return HttpServerResponse.jsonUnsafe(
              {
                type: "about:blank",
                title: problem.message,
                status: problem.status,
                code: problem.code,
                retryable: problem.status >= 500,
              },
              { status: problem.status, headers },
            );
          },
        }),
      );
    return handlers
      .handleRaw("capabilities", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
            Effect.flatMap(() =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) =>
                  decodeCapabilitiesInput(payload).pipe(
                    Effect.mapError(
                      BobCoordination.mapBobError({
                        code: "InvalidRequest",
                        status: 400,
                        message: "Invalid capabilities request.",
                      }),
                    ),
                  ),
                ),
                Effect.flatMap(() => admission.capabilities),
              ),
            ),
          ),
        ),
      )
      .handleRaw("submit", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) =>
                  admission.submit(
                    principal.subject,
                    payload,
                    args.request.headers["idempotency-key"],
                    principal.sessionId,
                    args.request.headers["x-bob-policy-digest"],
                  ),
                ),
              ),
            ),
          ),
        ),
      )
      .handleRaw("profile", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) => admission.profile(principal.subject, payload)),
              ),
            ),
          ),
        ),
      )
      .handleRaw("bundle", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) => admission.bundle(principal.subject, payload)),
              ),
            ),
          ),
        ),
      )
      .handleRaw("status", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) => admission.status(principal.subject, payload)),
              ),
            ),
          ),
        ),
      )
      .handleRaw("control", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) =>
                  admission.control(
                    principal.subject,
                    payload,
                    args.request.headers["idempotency-key"],
                    principal.sessionId,
                  ),
                ),
              ),
            ),
          ),
        ),
      )
      .handleRaw("find", (args) =>
        respond(
          requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
            Effect.flatMap((principal) =>
              readBody(args.request).pipe(
                Effect.flatMap((payload) => admission.find(principal.subject, payload)),
              ),
            ),
          ),
        ),
      );
  }),
);
