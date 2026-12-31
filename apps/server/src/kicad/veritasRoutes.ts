import * as SchemaForRoute from "effect/Schema";

class KiCadRouteError extends SchemaForRoute.TaggedError<KiCadRouteError>()("KiCadRouteError", {
  cause: SchemaForRoute.Defect(),
}) {}
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { VeritasCadAction } from "@t3tools/contracts/veritasCad";
import * as Config from "effect/Config";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import { ServerConfig } from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { kicadViewerSession } from "./http.ts";
import { VeritasBridge } from "./VeritasBridge.ts";

export const kicadVeritasRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const url = yield* Config.String("VERITAS_URL").pipe(Config.withDefault(""));
    const token = yield* Config.Redacted("VERITAS_API_TOKEN").pipe(
      Config.withDefault(Redacted.make("")),
    );
    const publicUrl = yield* Config.String("VERITAS_CAD_PUBLIC_URL").pipe(Config.withDefault(""));
    const bridge = new VeritasBridge(
      config.stateDir,
      url && Redacted.value(token) ? { url, token: Redacted.value(token), publicUrl } : null,
    );
    const access = Effect.fn("VeritasRoutes.access")(function* (operate: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestUrl = HttpServerRequest.toURL(request);
      if (Option.isNone(requestUrl)) return null;
      const session = kicadViewerSession(requestUrl.value);
      if (session) return operate && !session.canOperate ? null : session;
      const authorization = yield* authenticateRawRouteWithScope(
        operate ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
      );
      const cwd = requestUrl.value.searchParams.get("cwd");
      if (!cwd) return null;
      const fs = yield* FileSystem.FileSystem;
      return {
        cwd: yield* fs.realPath(cwd),
        canOperate: authorization.scopes.includes(AuthOrchestrationOperateScope),
      };
    });
    const handle = Effect.fn("VeritasRoutes.handle")(
      function* (operate: boolean) {
        const session = yield* access(operate);
        if (!session)
          return HttpServerResponse.text(
            "Reconnect with workspace operation access to use this action.",
            { status: 403 },
          );
        if (operate) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const action = yield* request.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(VeritasCadAction)),
          );
          yield* Effect.tryPromise({
            try: () => bridge.action(session.cwd, action),
            catch: (cause) => new KiCadRouteError({ cause }),
          });
        }
        const status = yield* Effect.tryPromise({
          try: () => bridge.status(session.cwd, session.canOperate),
          catch: (cause) => new KiCadRouteError({ cause }),
        });
        return yield* HttpServerResponse.json(status, { headers: { "Cache-Control": "no-store" } });
      },
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
      Effect.catch((error) =>
        HttpServerResponse.json(
          {
            error:
              error._tag === "KiCadRouteError" && error.cause instanceof Error
                ? error.cause.message
                : "Unable to complete the Veritas request. Check its connection and project settings.",
          },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        ),
      ),
    );
    return Layer.mergeAll(
      HttpRouter.add("GET", "/api/kicad/veritas", handle(false)),
      HttpRouter.add("POST", "/api/kicad/veritas", handle(true)),
      HttpRouter.add(
        "GET",
        "/api/kicad/veritas/snapshot/:token",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const requestUrl = HttpServerRequest.toURL(request);
          const snapshotToken = Option.isSome(requestUrl)
            ? (requestUrl.value.pathname.split("/").at(-1) ?? "")
            : "";
          const path = yield* Effect.tryPromise({
            try: () => bridge.snapshotPath(snapshotToken),
            catch: (cause) => new KiCadRouteError({ cause }),
          });
          if (!path)
            return HttpServerResponse.text("Design snapshot expired or not found.", {
              status: 404,
            });
          return yield* HttpServerResponse.file(path, {
            headers: {
              "Content-Type": "application/zip",
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
              "Content-Disposition": "attachment; filename=design.zip",
            },
          });
        }),
      ),
    );
  }),
);
