import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Old claims have no output pin. They can reconcile usage but cannot be
  // promoted to successful private evidence by a later receipt sweep.
  yield* sql`ALTER TABLE bob_builder_usage ADD COLUMN approved_path TEXT`;
  yield* sql`ALTER TABLE bob_builder_usage ADD COLUMN output_oid TEXT`;
});
