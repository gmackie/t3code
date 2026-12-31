import { assert, describe, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgeGraphApi from "./ForgeGraphApi.ts";
import * as ForgeGraphCredentials from "./ForgeGraphCredentials.ts";
import * as ForgeGraphLookups from "./forgeGraphLookups.ts";
import * as ForgeGraphSourceControlProvider from "./ForgeGraphSourceControlProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const head = "949ccb85b7233f853a4cf3cfdac9d410d52ff2b4";

/** forgegraf.com resolving gmackie/creator and accepting a new pull request; posts are recorded. */
function fakeForgeGraph() {
  const posted: Array<unknown> = [];
  const routes: Record<string, unknown> = {
    "GET /fg/repositories/resolve": {
      repository: { id: "repo-1", slug: "gmackie-creator", owner: "gmackie", repoName: "creator" },
    },
    "GET /fg/apps": { apps: [{ slug: "creator", repositoryId: "repo-1" }] },
    "POST /fg/prs": { id: "cs-26", pullRequest: { opened: true } },
  };
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname.slice("/api".length)}`;
    if (request.method === "POST" && request.body._tag === "Uint8Array")
      posted.push(decodeJson(new TextDecoder().decode(request.body.body)));
    const body = routes[key];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(encodeJson(body ?? { error: "Not found" }), {
          status: body === undefined ? 404 : 200,
        }),
      ),
    );
  });
  const base = Layer.mergeAll(
    TestSourceControlHost.layer({
      git: { resolveCommit: () => Effect.succeed({ commitSha: head }) },
    }),
    // An environment token, so no test reads the forge CLI's file.
    Layer.succeed(HostProcess.Environment, { FG_API_TOKEN: "fg_env" }),
    Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home"),
    FileSystem.layerNoop({ readFileString: () => Effect.succeed("Body") }),
    Path.layer,
    Layer.succeed(HttpClient.HttpClient, client),
  );
  const layer = ForgeGraphApi.layer.pipe(
    Layer.provide(ForgeGraphCredentials.layer),
    Layer.provideMerge(base),
  );
  return { layer, posted };
}

const create = (input: { readonly title: string; readonly draft?: boolean }) => {
  const fake = fakeForgeGraph();
  return ForgeGraphLookups.make.pipe(
    Effect.flatMap(ForgeGraphSourceControlProvider.makeWith),
    Effect.flatMap((provider) =>
      provider.createChangeRequest({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("forgegraph"),
            name: "ForgeGraph",
            baseUrl: "https://git.forgegraf.com",
          },
          remoteName: "origin",
          remoteUrl: "git@git.forgegraf.com:gmackie/creator.git",
        },
        baseRefName: "master",
        headSelector: "feature/CREA2-9",
        bodyFile: "/tmp/body.md",
        ...input,
      }),
    ),
    Effect.provide(fake.layer),
    Effect.as(fake.posted),
  );
};

describe("ForgeGraphSourceControlProvider.createChangeRequest", () => {
  it.effect("opens a draft as Forgejo marks one, with a WIP title", () =>
    Effect.gen(function* () {
      const draft = yield* create({ title: "CREA2-9: add exports", draft: true });
      assert.deepStrictEqual(
        draft.map((body) => (body as { title: string }).title),
        ["WIP: CREA2-9: add exports"],
      );

      const marked = yield* create({ title: "[WIP] CREA2-9: add exports", draft: true });
      assert.strictEqual((marked[0] as { title: string }).title, "[WIP] CREA2-9: add exports");

      // A FORGE-502 server reads the flag; an older one ignores it and Forgejo reads the title.
      assert.strictEqual((draft[0] as { draft?: boolean }).draft, true);

      const ready = yield* create({ title: "CREA2-9: add exports" });
      assert.strictEqual((ready[0] as { title: string }).title, "CREA2-9: add exports");
      assert.notProperty(ready[0], "draft");
    }),
  );
});
