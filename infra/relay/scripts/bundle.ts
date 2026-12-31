import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { RELAY_API_SETTINGS } from "../src/deploymentConfig.ts";

const bundleRelay = Effect.fn("relay.bundle")(function* (output: string) {
  const bundle = yield* WorkerBundle;
  const path = yield* Path.Path;
  const { files } = yield* bundle.build({
    id: "Api",
    main: yield* path.fromFileUrl(new URL("../src/packageWorker.ts", import.meta.url)),
    entry: { kind: "external" },
    compatibility: RELAY_API_SETTINGS.compatibility,
    stack: { name: "T3CodeRelay", stage: "package" },
    extraOptions: {
      preserveEntrySignatures: "strict",
      output: { codeSplitting: false, entryFileNames: "worker.js", sourcemap: false },
    },
  });

  // The Cloudflare preset leaks internal chunk helpers as named exports in
  // single-file mode. workerd treats every export as an entrypoint.
  const [file] = files;
  if (files.length !== 1 || file.path !== "worker.js" || typeof file.content !== "string") {
    return yield* new Bundle.BundleError({ message: "Unexpected relay module inventory" });
  }
  const content = file.content;
  const result = yield* Bundle.build(
    {
      input: "public.js",
      external: [/^node:/, "cloudflare:workers"],
      plugins: [
        {
          name: "relay-entry",
          resolveId: (id) => (id === "public.js" || id === "worker.js" ? id : null),
          load: (id) =>
            id === "public.js"
              ? 'export { default, HistoryMirrorObject, HookInboxObject } from "worker.js";'
              : id === "worker.js"
                ? content
                : null,
        },
      ],
    },
    { format: "esm", minify: true, keepNames: true, entryFileNames: "worker.js" },
  );

  const [worker] = result.files;
  if (
    result.files.length !== 1 ||
    worker.path !== "worker.js" ||
    typeof worker.content !== "string"
  ) {
    return yield* new Bundle.BundleError({ message: "Unexpected public module inventory" });
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(output, worker.content, { flag: "wx" });
});

if (import.meta.main) {
  const command = Command.make("bundle", { output: Flag.String("output") }, ({ output }) =>
    bundleRelay(output),
  );
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
