import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bob_execution_store (id TEXT NOT NULL)`;
  yield* sql`INSERT INTO bob_execution_store VALUES (lower(hex(randomblob(16))))`;
  // Older admissions have no reviewed grant. Never promote them to the current grant.
  yield* sql`ALTER TABLE bob_execution_admissions ADD COLUMN policy_digest TEXT`;
  yield* sql`ALTER TABLE bob_execution_admissions ADD COLUMN session_id TEXT`;
  yield* sql`CREATE TABLE bob_execution_controls (
    command_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES bob_execution_admissions(request_id),
    fingerprint TEXT NOT NULL,
    action TEXT NOT NULL,
    run_id TEXT NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX bob_controls_by_request ON bob_execution_controls(request_id)`;
});
