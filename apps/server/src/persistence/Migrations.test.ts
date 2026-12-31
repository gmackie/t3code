import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  reconcileMigrationLedger,
  runMigrations,
} from "./Migrations.ts";
import BoundedShellLookups from "./Migrations/180_BoundedShellLookups.ts";
import BobExecutionAdmission from "./Migrations/181_BobExecutionAdmission.ts";
import BobExecutionPublications from "./Migrations/182_BobExecutionPublications.ts";
import PeerLinks from "./Migrations/070_PeerLinks.ts";
import PeerLinkFence from "./Migrations/071_PeerLinkFence.ts";
import WaitingLinkRequestIndex from "./Migrations/072_WaitingLinkRequestIndex.ts";

// Each case gets its own database: OrchestrationV2 is not re-runnable, so a
// shared database would make later ledger rewinds re-run it.
const withFreshDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const readLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly migration_id: number;
    readonly name: string;
    readonly created_at: string;
  }>`SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id`;
});

const assertLedgerMatchesManifest = (throughId = Number.POSITIVE_INFINITY) =>
  Effect.gen(function* () {
    const rows = yield* readLedger;
    assert.deepStrictEqual(
      rows.map((row) => [row.migration_id, row.name]),
      migrationManifest.filter(([id]) => id <= throughId).map(([id, name]) => [id, name]),
    );
  });

/** Every migration from `fromId` on that the ledger did not already record by name. */
const manifestFrom = (fromId: number, ...recorded: ReadonlyArray<string>) =>
  migrationManifest.filter(([id, name]) => id >= fromId && !recorded.includes(name));

const threadColumns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(projection_threads)`;
  return columns.map((column) => column.name);
});

describe("migration ledger reconciliation", () => {
  it.effect("upgrades a GMACKO ledger from its own numbering onto Orchestration V2", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 53 });
        // The lane recorded its thread-import migrations at 50/51 and shifted
        // upstream's 50-53 to 52-55, the ledger installed GMACKO builds carry.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 50`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (50, 'ExternalThreadImports', '2026-09-06 00:00:00'),
          (51, 'ExternalThreadImportEnvironments', '2026-09-06 00:00:00'),
          (52, 'ProjectionThreadPullRequests', '2026-09-07 00:00:00'),
          (53, 'ProjectionThreadMessageContext', '2026-09-08 00:00:00'),
          (54, 'ProjectionThreadTitleState', '2026-09-09 00:00:00'),
          (55, 'PullRequestFilesViewed', '2026-09-10 00:00:00')`;

        yield* runMigrations();

        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "ProjectionThreadTitleState")?.created_at,
          "2026-09-09 00:00:00",
        );
        assert.isUndefined(rows.find((row) => row.name === "ExternalThreadImports"));
        assert.include(yield* threadColumns, "auto_settle_disabled_at");
      }),
    ),
  );

  it.effect("adds upstream thread columns when lane imports occupied their migration ids", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 47 });
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (48, 'ExternalThreadImports', '2026-09-06 00:00:00'),
          (49, 'ExternalThreadImportEnvironments', '2026-09-06 00:00:00')`;
        yield* runMigrations({ toMigrationInclusive: 53 });
        yield* assertLedgerMatchesManifest(53);
        const columns = yield* threadColumns;
        assert.include(columns, "branch_pull_request_json");
        assert.include(columns, "active_order_key");
      }),
    ),
  );

  it.effect("preserves a title state column installed by the local recovery", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 53 });
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 52`;
        yield* runMigrations({ toMigrationInclusive: 53 });
        yield* assertLedgerMatchesManifest(53);
        const columns = yield* threadColumns;
        assert.equal(columns.filter((column) => column === "title_state_json").length, 1);
      }),
    ),
  );

  it.effect("leaves an aligned ledger untouched", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        yield* runMigrations();
        const before = yield* readLedger;
        yield* reconcileMigrationLedger();
        const after = yield* readLedger;
        assert.deepStrictEqual(after, before);
      }),
    ),
  );

  it.effect("re-keys a complete ledger without repeating applied migrations", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const before = yield* readLedger;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id IN (80, 81)`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = migration_id - 100 WHERE migration_id IN (180, 181)`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = 100 - migration_id WHERE migration_id < 0`;
        // Startup migrates only when the history reads as behind this build.
        assert.isBelow((yield* checkMigrations()).latest, BUILD_MIGRATION_HEAD);

        assert.deepStrictEqual(yield* runMigrations(), []);

        assert.deepStrictEqual(yield* readLedger, before);
        assert.strictEqual((yield* checkMigrations()).latest, BUILD_MIGRATION_HEAD);
      }),
    ),
  );

  it.effect("imports upstream 180–192 without repeating its migrations or losing lane tables", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const upstream = (yield* readLedger).filter((row) => row.migration_id >= 186);
        yield* sql`DROP TABLE bob_execution_controls`;
        yield* sql`DROP TABLE bob_builder_usage`;
        yield* sql`DROP TABLE bob_execution_store`;
        yield* sql`DROP TABLE bob_execution_publications`;
        yield* sql`DROP TABLE bob_execution_receipts`;
        yield* sql`DROP TABLE bob_execution_admissions`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 180 AND 185`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id >= 186`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id - 6 WHERE migration_id < 0`;

        assert.isBelow((yield* checkMigrations()).latest, BUILD_MIGRATION_HEAD);
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id >= 180 && id <= 185),
        );
        yield* assertLedgerMatchesManifest();
        assert.deepStrictEqual(
          (yield* readLedger).filter((row) => row.migration_id >= 186),
          upstream,
        );
        yield* sql`INSERT INTO bob_execution_admissions
          (request_id, attempt_id, owner, request_json, launch_json, admission_json)
          VALUES ('imported', 'attempt', 'owner', '{}', '{}', '{}')`;
        yield* sql`INSERT INTO bob_execution_publications (request_id, result_json)
          VALUES ('imported', '{}')`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("repairs a lane ledger renumbered by an upstream sync", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 45 });

        // A real GMACKO profile after several rebases: lane migrations recorded
        // under stale ids (some twice), lane-only rows the manifest no longer
        // knows, upstream migrations never applied by name, and the schema
        // missing the columns those skipped migrations would have added.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 33`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (33, 'ProjectionThreadsSettled', '2026-07-28 17:23:21'),
          (34, 'ProjectionThreadsSnoozed', '2026-07-29 19:19:41'),
          (35, 'ProjectionThreadTitleRegeneration', '2026-08-01 04:34:11'),
          (36, 'ExternalThreadImports', '2026-08-02 18:38:14'),
          (37, 'ExternalThreadImportEnvironments', '2026-08-02 18:38:14'),
          (38, 'ProjectionThreadsPinned', '2026-08-05 21:47:22'),
          (39, 'ProjectionThreadsPinOrderKey', '2026-08-08 21:56:11'),
          (40, 'ProjectionProjectFaviconPath', '2026-08-13 05:30:00'),
          (41, 'ExternalThreadImports', '2026-08-13 05:30:00'),
          (42, 'ExternalThreadImportEnvironments', '2026-08-13 05:30:00'),
          (43, 'RepairCustomLocalMigrationSchema', '2026-08-13 07:12:03'),
          (44, 'RepairCustomLocalProjectionIndexes', '2026-08-16 16:57:04'),
          (45, 'AuthSessionClientConnection', '2026-08-23 03:32:22'),
          (99, 'OrchestrationV2Events', '2026-08-23 03:32:22')`;
        yield* sql`ALTER TABLE projection_threads DROP COLUMN linked_pull_request_json`;
        yield* sql`ALTER TABLE projection_threads DROP COLUMN unsettled_at`;

        yield* runMigrations({ toMigrationInclusive: 53 });

        yield* assertLedgerMatchesManifest(53);
        const columns = yield* threadColumns;
        assert.include(columns, "linked_pull_request_json");
        assert.include(columns, "unsettled_at");
        // Re-keyed rows keep the application time of their first run.
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "ProjectionThreadsPinOrderKey")?.created_at,
          "2026-08-08 21:56:11",
        );
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 62 and 63", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 61 });
        // custom-local released its lane migrations as 62 and 63.
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (62, 'BoundedShellLookups', '2026-10-12 08:00:00'),
          (63, 'BobExecutionAdmission', '2026-10-18 08:00:00')`;

        yield* runMigrations();

        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "BobExecutionAdmission")?.created_at,
          "2026-10-18 08:00:00",
        );
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_items_failed_error_idx'
        `;
        assert.strictEqual(indexes.length, 1);
        const v1Activities = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projection_thread_activities'
        `;
        assert.deepStrictEqual(v1Activities, []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 65 and 66", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 64 });
        // custom-local released its lane migrations as 65 and 66.
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (65, 'BoundedShellLookups', '2026-10-19 08:00:00'),
          (66, 'BobExecutionAdmission', '2026-10-18 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(65, "BoundedShellLookups", "BobExecutionAdmission"),
        );
        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "BoundedShellLookups")?.created_at,
          "2026-10-19 08:00:00",
        );
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_provider_turns_codex_native_id_idx'
        `;
        assert.strictEqual(indexes.length, 1);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 67 and 68", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 66 });
        // custom-local released its lane migrations as 67 and 68.
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (67, 'BoundedShellLookups', '2026-10-20 08:00:00'),
          (68, 'BobExecutionAdmission', '2026-10-20 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(67, "BoundedShellLookups", "BobExecutionAdmission"),
        );
        yield* assertLedgerMatchesManifest();
        const columns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('peer_environment_links') WHERE name = 'fenced'
        `;
        assert.strictEqual(columns.length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 68", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 67 });
        // custom-local released its lane migrations as 68 through 72.
        yield* PeerLinks;
        yield* PeerLinkFence;
        yield* WaitingLinkRequestIndex;
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (68, 'PeerLinks', '2026-10-21 08:00:00'),
          (69, 'PeerLinkFence', '2026-10-21 08:00:00'),
          (70, 'WaitingLinkRequestIndex', '2026-10-21 08:00:00'),
          (71, 'BoundedShellLookups', '2026-10-21 08:00:00'),
          (72, 'BobExecutionAdmission', '2026-10-21 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(
            68,
            "PeerLinks",
            "PeerLinkFence",
            "WaitingLinkRequestIndex",
            "BoundedShellLookups",
            "BobExecutionAdmission",
          ),
        );
        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "PeerLinks")?.created_at,
          "2026-10-21 08:00:00",
        );
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_items_stop_request_idx'
        `;
        assert.strictEqual(indexes.length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 69", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 68 });
        // custom-local released its lane migrations as 69 through 73.
        yield* PeerLinks;
        yield* PeerLinkFence;
        yield* WaitingLinkRequestIndex;
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (69, 'PeerLinks', '2026-10-24 08:00:00'),
          (70, 'PeerLinkFence', '2026-10-24 08:00:00'),
          (71, 'WaitingLinkRequestIndex', '2026-10-24 08:00:00'),
          (72, 'BoundedShellLookups', '2026-10-24 08:00:00'),
          (73, 'BobExecutionAdmission', '2026-10-24 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(
            69,
            "PeerLinks",
            "PeerLinkFence",
            "WaitingLinkRequestIndex",
            "BoundedShellLookups",
            "BobExecutionAdmission",
          ),
        );
        yield* assertLedgerMatchesManifest();
        const triggers = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.strictEqual(triggers.length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 73", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 72 });
        // custom-local released BoundedShellLookups and BobExecutionAdmission as 73 and 74.
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (73, 'BoundedShellLookups', '2026-10-29 08:00:00'),
          (74, 'BobExecutionAdmission', '2026-10-29 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(73, "BoundedShellLookups", "BobExecutionAdmission"),
        );
        yield* assertLedgerMatchesManifest();
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_items_active_run_idx'
        `;
        assert.strictEqual(indexes.length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 74 to 76", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 73 });
        // custom-local released BoundedShellLookups and BobExecutionAdmission as 74 and 75.
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (74, 'BoundedShellLookups', '2026-10-30 08:00:00'),
          (75, 'BobExecutionAdmission', '2026-10-30 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(74, "BoundedShellLookups", "BobExecutionAdmission"),
        );
        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "BobExecutionAdmission")?.created_at,
          "2026-10-30 08:00:00",
        );
        const projectColumns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('projection_projects')
          WHERE name IN ('pinned_at', 'archived_at')
        `;
        assert.strictEqual(projectColumns.length, 2);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile after upstream claimed 77", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 76 });
        // custom-local released BoundedShellLookups and BobExecutionAdmission as 77 and 78.
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
        yield* BoundedShellLookups;
        yield* BobExecutionAdmission;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (77, 'BoundedShellLookups', '2026-11-01 08:00:00'),
          (78, 'BobExecutionAdmission', '2026-11-01 08:00:00')`;

        const executed = yield* runMigrations();

        assert.deepStrictEqual(
          executed,
          manifestFrom(77, "BoundedShellLookups", "BobExecutionAdmission"),
        );
        yield* assertLedgerMatchesManifest();
        const rows = yield* readLedger;
        assert.deepStrictEqual(
          rows.find((row) => row.name === "BoundedShellLookups")?.created_at,
          "2026-11-01 08:00:00",
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  // custom-local released the lane at 80, 81 and 99, with upstream's 80-96 at 82-98 and 97-135 at
  // 100-138, before lane migrations moved past upstream's highest id.
  const seedInterleavedLane = (throughId: number) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: throughId });
      yield* BoundedShellLookups;
      yield* BobExecutionAdmission;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id >= 80`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 2 - migration_id WHERE migration_id BETWEEN -96 AND -80`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 3 - migration_id WHERE migration_id < 0`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
        (80, 'BoundedShellLookups', '2026-11-04 08:00:00'),
        (81, 'BobExecutionAdmission', '2026-11-04 08:00:00')`;
      if (throughId < 97) return;
      yield* BobExecutionPublications;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
        (99, 'BobExecutionPublications', '2026-11-16 08:00:00')`;
    });

  it.effect("upgrades a custom-local profile after upstream claimed 136 to 179", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedInterleavedLane(135);
        yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-12-12 08:00:00' WHERE migration_id = 138`;
        yield* sql`INSERT INTO bob_execution_admissions
          (request_id, attempt_id, owner, request_json, launch_json, admission_json)
          VALUES ('request', 'attempt', 'owner', '{}', '{}', '{}')`;
        const seeded = yield* readLedger;
        assert.deepStrictEqual(
          seeded
            .filter((row) => [80, 81, 82, 98, 99, 100, 138].includes(row.migration_id))
            .map((row) => row.name),
          [
            "BoundedShellLookups",
            "BobExecutionAdmission",
            "ScheduledTaskThreadMode",
            "RepairStaleTitleRegeneration",
            "BobExecutionPublications",
            "IssueTrackerBindings",
            "ScheduledTaskGateScript",
          ],
        );
        // Update preflight and startup read this before anything is re-keyed.
        assert.strictEqual((yield* checkMigrations()).latest, 135);

        assert.deepStrictEqual(
          yield* runMigrations(),
          manifestFrom(
            136,
            "BoundedShellLookups",
            "BobExecutionAdmission",
            "BobExecutionPublications",
          ),
        );

        yield* assertLedgerMatchesManifest();
        const createdAt = new Map(
          (yield* readLedger).map((row) => [row.migration_id, row.created_at]),
        );
        assert.strictEqual(createdAt.get(135), "2026-12-12 08:00:00");
        assert.strictEqual(createdAt.get(180), "2026-11-04 08:00:00");
        assert.strictEqual(createdAt.get(182), "2026-11-16 08:00:00");
        assert.strictEqual((yield* sql`SELECT * FROM bob_execution_admissions`).length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* sql`PRAGMA quick_check`, [{ quick_check: "ok" }]);
      }),
    ),
  );

  it.effect("upgrades a custom-local profile from before BobExecutionPublications", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        yield* seedInterleavedLane(96);

        assert.deepStrictEqual(
          yield* runMigrations(),
          manifestFrom(97, "BoundedShellLookups", "BobExecutionAdmission"),
        );

        yield* assertLedgerMatchesManifest();
        assert.deepStrictEqual(yield* runMigrations(), []);
      }),
    ),
  );

  it.effect("resumes below the lane migrations after one upstream migration failed", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedInterleavedLane(135);
        yield* sql`CREATE TABLE provider_auto_update_releases (blocked TEXT)`;

        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual(
          (yield* readLedger).map((row) => row.migration_id),
          migrationManifest.map(([id]) => id).filter((id) => id <= 176 || (id >= 180 && id <= 182)),
        );
        assert.strictEqual((yield* checkMigrations()).latest, 176);

        yield* sql`DROP TABLE provider_auto_update_releases`;
        assert.deepStrictEqual(
          yield* runMigrations(),
          manifestFrom(
            177,
            "BoundedShellLookups",
            "BobExecutionAdmission",
            "BobExecutionPublications",
          ),
        );
        yield* assertLedgerMatchesManifest();
      }),
    ),
  );

  it.effect("repairs a ledger where lane migrations once claimed upstream ids", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 53 });

        // The nightly profile recorded lane migrations at 36/37, so upstream
        // 036/037 never ran and pinned_at is missing.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (36, 37, 44, 45)`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (36, 'ExternalThreadImports', '2026-08-04 06:57:30'),
          (37, 'ExternalThreadImportEnvironments', '2026-08-04 06:57:30')`;
        yield* sql`ALTER TABLE projection_threads DROP COLUMN pinned_at`;

        yield* runMigrations({ toMigrationInclusive: 53 });

        yield* assertLedgerMatchesManifest(53);
        assert.include(yield* threadColumns, "pinned_at");
      }),
    ),
  );

  it.effect("re-runs the index migrations early lane rows held at 19, 29 and 30", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        // The GMACKO install's ledger: a lane migration at 19 and another
        // recorded twice at 29/30, so upstream's index migrations there never
        // ran by name. 29's and 30's indexes exist anyway; 19's are missing.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (19, 29, 30)`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES
          (19, 'ProjectionThreadsWorktreeMetadata', '2026-03-29 00:00:00'),
          (29, 'CanonicalizeModelSelectionProviderInstanceIds', '2026-05-02 00:00:00'),
          (30, 'CanonicalizeModelSelectionProviderInstanceIds', '2026-05-08 00:00:00')`;
        yield* sql`DROP INDEX idx_projection_projects_workspace_root_deleted_at`;
        yield* sql`DROP INDEX idx_projection_threads_project_deleted_created`;

        const executed = yield* runMigrations();

        // 29 indexes V1 tables that DropUnusedV1Projections (63) already dropped, so it is
        // recorded without running.
        assert.deepStrictEqual(executed, [
          [19, "ProjectionSnapshotLookupIndexes"],
          [30, "ProjectionThreadShellArchiveIndexes"],
        ]);
        yield* assertLedgerMatchesManifest();
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
        `;
        const names = indexes.map((index) => index.name);
        assert.include(names, "idx_projection_projects_workspace_root_deleted_at");
        assert.include(names, "idx_projection_threads_project_deleted_created");
        assert.include(names, "idx_projection_threads_shell_active");
      }),
    ),
  );

  it.effect("leaves foreign rows in place so collision checks stay loud", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        // Another checkout's migration claimed slot 1. Its code is not ours to
        // re-run and its name is not a known retired lane migration, so the
        // reconciler must not touch the ledger.
        yield* sql`UPDATE effect_sql_migrations
          SET name = 'SomebodyElsesMigration' WHERE migration_id = 1`;
        const before = yield* readLedger;

        yield* reconcileMigrationLedger();

        assert.deepStrictEqual(yield* readLedger, before);
      }),
    ),
  );

  it.effect("does nothing before the ledger table exists", () =>
    withFreshDatabase(
      Effect.gen(function* () {
        yield* reconcileMigrationLedger();
        const sql = yield* SqlClient.SqlClient;
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
        `;
        assert.strictEqual(tables.length, 0);
      }),
    ),
  );
});

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
      assert.equal(CliError.getUserMessage(failure), failure.message);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 189 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 192 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
      const [authored] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_master
        WHERE type = 'index' AND name = 'orchestration_v2_projection_messages_latest_authored_idx'
      `;
      assert.include(authored!.sql, "json_extract(payload_json, '$.scheduledTaskId') IS NULL");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 193 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 194 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
