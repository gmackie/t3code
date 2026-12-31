import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bob_builder_usage (
    request_id TEXT PRIMARY KEY REFERENCES bob_execution_admissions(request_id),
    thread_id TEXT NOT NULL UNIQUE,
    claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0,1)),
    usage_json TEXT NOT NULL
  )`;
});
