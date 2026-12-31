import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Compare immutable objects, never a checkout that could have changed between
// the provider write and T3's checkpoint. No extra parent may enter the bundle.
export const valid = Effect.fn("BuilderEvidence.valid")(function* <E>(
  sql: SqlClient.SqlClient,
  requestId: string,
  commit: string,
  git: (args: string[]) => Effect.Effect<string, E>,
) {
  const [pin] = yield* sql<{
    approved_path: string | null;
    output_oid: string | null;
    base: string;
  }>`SELECT u.approved_path,u.output_oid,json_extract(a.request_json,'$.workspace.baseRevision') AS base
    FROM bob_builder_usage u JOIN bob_execution_admissions a ON a.request_id=u.request_id
    WHERE u.request_id=${requestId}`;
  if (!pin) return true;
  if (!pin.approved_path || !pin.output_oid || !/^[a-f0-9]{40}$/.test(pin.base)) return false;
  const read = (args: string[]) =>
    git(["--no-replace-objects", ...args]).pipe(Effect.orElseSucceed(() => ""));
  const parents = yield* read(["rev-list", "-n", "1", "--parents", commit]);
  if (parents !== commit + " " + pin.base) return false;
  const change = yield* read([
    "diff-tree",
    "-r",
    "--raw",
    "--no-commit-id",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--no-textconv",
    "-z",
    pin.base,
    commit,
    "--",
  ]);
  const exact = /^:100644 100644 [a-f0-9]{40} ([a-f0-9]{40}) M\0([^\0]+)\0$/.exec(change);
  return exact?.[1] === pin.output_oid && exact[2] === pin.approved_path;
});
