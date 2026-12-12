import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";

import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0041 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0047 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration0048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration0050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration0051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration0053 from "./Migrations/053_PullRequestFilesViewed.ts";
import Migration0054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration0055 from "./Migrations/055_OrchestrationV2.ts";
import Migration0056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import Migration0057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import Migration0058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import Migration0059 from "./Migrations/059_McpAppModelContext.ts";
import Migration0060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import Migration0061 from "./Migrations/061_PullRequestReviewGuides.ts";
import Migration0062 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import Migration0063 from "./Migrations/063_DropUnusedV1Projections.ts";
import Migration0064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import Migration0065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import Migration0066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import Migration0067 from "./Migrations/067_WebhookDedupe.ts";
import Migration0068 from "./Migrations/068_ShellStopRequestIndex.ts";
import Migration0069 from "./Migrations/069_ThreadMessageSearch.ts";
// GMACKO lane migrations, released as 68-70 and 69-71 before upstream claimed 68 and 69.
import PeerLinks from "./Migrations/070_PeerLinks.ts";
import PeerLinkFence from "./Migrations/071_PeerLinkFence.ts";
import WaitingLinkRequestIndex from "./Migrations/072_WaitingLinkRequestIndex.ts";
import Migration0073 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import Migration0074 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import Migration0075 from "./Migrations/075_SubagentDeliveryState.ts";
import Migration0076 from "./Migrations/076_ProjectionProjectsPinArchive.ts";
import Migration0077 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import Migration0078 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import Migration0079 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
// GMACKO lane migration, released as 59, 62, 65, 67, 71, 72, 73, 74, 77 and 78 before upstream claimed those ids.
import BoundedShellLookups from "./Migrations/080_BoundedShellLookups.ts";
// T3CODE-6 Bob admission; released as 59 on main and 63, 66, 68, 72, 73, 74, 75, 78 and 79 on custom-local
// before upstream claimed those ids.
import BobExecutionAdmission from "./Migrations/081_BobExecutionAdmission.ts";
// Upstream claimed 80 after the lane's BoundedShellLookups. Name stays stable so the ledger re-keys it.
import Migration0082 from "./Migrations/082_ScheduledTaskThreadMode.ts";

/**
 * Upstream's ThreadFailureLookupIndex (62) and the lane's BoundedShellLookups both create
 * `orchestration_v2_projection_turn_items_failed_error_idx` without IF NOT EXISTS, and run in
 * either order (fresh installs vs. reconcileMigrationLedger backfills). Dropping the identical
 * index first lets both orders succeed with the same schema.
 */
const dropSharedFailedErrorIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_error_idx`;
});
const Migration0062Shared = Effect.andThen(dropSharedFailedErrorIndex, Migration0062);
const BoundedShellLookupsShared = Effect.andThen(dropSharedFailedErrorIndex, BoundedShellLookups);
import UpstreamMigration0083 from "./Migrations/083_ProjectionMessageSearchText.ts";
import UpstreamMigration0084 from "./Migrations/084_TurnItemConversationIndex.ts";
import UpstreamMigration0085 from "./Migrations/085_CommandReadIndexes.ts";
import UpstreamMigration0086 from "./Migrations/086_LastExecutedRunIndex.ts";
import UpstreamMigration0087 from "./Migrations/087_TurnItemCounts.ts";
import UpstreamMigration0088 from "./Migrations/088_QueuedTurnInputIndex.ts";
import UpstreamMigration0089 from "./Migrations/089_ProjectionProjectsCustomTitle.ts";
import UpstreamMigration0090 from "./Migrations/090_TurnItemTypeStatusIndex.ts";
import UpstreamMigration0091 from "./Migrations/091_ShellThreadReadIndexes.ts";
import Migration0092 from "./Migrations/092_AuthConnectDevices.ts";
import Migration0093 from "./Migrations/093_AuthConnectDeniedRequests.ts";
import Migration0094 from "./Migrations/094_QueuedTurnInputIndexJsonValid.ts";
import Migration0095 from "./Migrations/095_ProviderTurnAttemptIndex.ts";
import Migration0096 from "./Migrations/096_TurnItemMessageOrdinalIndex.ts";
import Migration0097 from "./Migrations/097_TurnItemInlineWorkOutput.ts";
import Migration0098 from "./Migrations/098_RepairStaleTitleRegeneration.ts";
import BobExecutionPublications from "./Migrations/099_BobExecutionPublications.ts";
import IssueTrackerBindings from "./Migrations/100_IssueTrackerBindings.ts";
import BackgroundRecoveryIndexes from "./Migrations/102_BackgroundRecoveryIndexes.ts";
import ActiveShellIndexIndexes from "./Migrations/101_ActiveShellIndexIndexes.ts";

import Migration0103 from "./Migrations/103_TurnStartReadIndexes.ts";
import Migration0104 from "./Migrations/104_DelegatedTaskReadIndexes.ts";
import Migration0105 from "./Migrations/105_ThreadItemCounts.ts";
import Migration0106 from "./Migrations/106_IssueTrackerAdditionalScopes.ts";
import Migration0107 from "./Migrations/107_ProjectionProjectsTrackedFolders.ts";
import Migration0108 from "./Migrations/108_TaskFolders.ts";
import Migration0109 from "./Migrations/109_WorktreePathKeyIndex.ts";
import Migration0110 from "./Migrations/110_DeferredSlashCommandIndex.ts";
import Migration0111 from "./Migrations/111_AgentFeedback.ts";
import Migration0112 from "./Migrations/112_IssueTrackerAccounts.ts";
import Migration0113 from "./Migrations/113_Workflows.ts";
import Migration0114 from "./Migrations/114_SupersededRunAttemptIndex.ts";
import Migration0115 from "./Migrations/115_LayoutCommandApprovals.ts";
import Migration0116 from "./Migrations/116_WorkflowSkippedRuns.ts";
import Migration0117 from "./Migrations/117_WorkflowRunIndexes.ts";
import Migration0118 from "./Migrations/118_WorkflowRunTags.ts";
import Migration0119 from "./Migrations/119_ForkHistoryMembership.ts";
import Migration0120 from "./Migrations/120_WorkflowMailSender.ts";
import Migration0121 from "./Migrations/121_WorkflowPools.ts";
import Migration0122 from "./Migrations/122_WorkflowRunSubject.ts";
import Migration0123 from "./Migrations/123_PeerLinkReachabilityErrors.ts";
// Upstream's 121 and 122, placed after the lane migrations. Re-keyed by name.
import Migration0124 from "./Migrations/124_AgentFeedbackErrorCode.ts";
import Migration0125 from "./Migrations/125_WorkflowOpenedRunReceipts.ts";

import Migration0126 from "./Migrations/126_WorkflowRunTagIndex.ts";
import Migration0127 from "./Migrations/127_PullRequestThreadIndex.ts";
import Migration0128 from "./Migrations/128_WorkflowRunReferenceLookup.ts";
import Migration0129 from "./Migrations/129_ScheduledTaskPendingOutcome.ts";
import Migration0130 from "./Migrations/130_ScheduledRunPromptIndex.ts";
import Migration0131 from "./Migrations/131_RunRestartContinuationIndex.ts";
import Migration0132 from "./Migrations/132_PendingSettleScripts.ts";
import Migration0133 from "./Migrations/133_CleanMessageSearchIndex.ts";
import Migration0134 from "./Migrations/134_WorkflowRunResultPreviews.ts";
import Migration0135 from "./Migrations/135_DropCommandReceiptSequenceIndex.ts";
import Migration0136 from "./Migrations/136_StripStoredToolOutputImageBytes.ts";
import Migration0137 from "./Migrations/137_RefreshLinkLabelSearchText.ts";
import Migration0138 from "./Migrations/138_ScheduledTaskGateScript.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadsSettled", Migration0033],
  [34, "ProjectionThreadsSnoozed", Migration0034],
  [35, "ProjectionThreadTitleRegeneration", Migration0035],
  [36, "ProjectionThreadsPinned", Migration0036],
  [37, "ProjectionTurnsKeysetIndex", Migration0037],
  [38, "ProjectionThreadsPinOrderKey", Migration0038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration0039],
  [40, "ProjectionProjectFaviconPath", Migration0040],
  [41, "AuthSessionClientConnection", Migration0041],
  [42, "ProjectionThreadLinkedPullRequest", Migration0042],
  [43, "ProjectionThreadsUnsettledAt", Migration0043],
  [44, "ClearAutomaticProjectModelDefaults", Migration0044],
  [45, "ProjectionProjectsAutoPull", Migration0045],
  [46, "RepairAutomaticSettlementTimestamps", Migration0046],
  [47, "ProjectionProjectIcon", Migration0047],
  [48, "ProjectionThreadBranchPullRequest", Migration0048],
  [49, "ProjectionThreadsActiveOrderKey", Migration0049],
  [50, "ProjectionThreadPullRequests", Migration0050],
  [51, "ProjectionThreadMessageContext", Migration0051],
  [52, "ProjectionThreadTitleState", Migration0052],
  [53, "PullRequestFilesViewed", Migration0053],
  [54, "ProjectionThreadsAutoSettleDisabledAt", Migration0054],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", Migration0055],
  [56, "RemoveRedundantProjectionIndexes", Migration0056],
  [57, "ScheduledTaskWebhooks", Migration0057],
  [58, "WebhookRelayDeliveries", Migration0058],
  [59, "McpAppModelContext", Migration0059],
  [60, "ThreadSnapshotWindowIndexes", Migration0060],
  [61, "PullRequestReviewGuides", Migration0061],
  [62, "ThreadFailureLookupIndex", Migration0062Shared],
  [63, "DropUnusedV1Projections", Migration0063],
  [64, "CanonicalizeThreadPullRequestLinks", Migration0064],
  [65, "CodexUsageNativeTurnIndex", Migration0065],
  [66, "RepairClientSettlementTimestamps", Migration0066],
  [67, "WebhookDedupe", Migration0067],
  [68, "ShellStopRequestIndex", Migration0068],
  [69, "ThreadMessageSearch", Migration0069],
  // Released as 68-70 and 69-71 on the GMACKO lane; reconcileMigrationLedger re-keys them by name.
  [70, "PeerLinks", PeerLinks],
  [71, "PeerLinkFence", PeerLinkFence],
  [72, "WaitingLinkRequestIndex", WaitingLinkRequestIndex],
  [73, "ActiveTurnItemIndexes", Migration0073],
  [74, "ExcludeAttachmentPlaceholdersFromSearch", Migration0074],
  [75, "SubagentDeliveryState", Migration0075],
  [76, "ProjectionProjectsPinArchive", Migration0076],
  [77, "RepairBooleanSettledOverride", Migration0077],
  [78, "DropOrchestrationEventCorrelationIndex", Migration0078],
  [79, "DelegatedRecoveryIndexes", Migration0079],
  // Released as 59, 62, 65, 67, 71, 72, 73, 74, 77 and 78 on the GMACKO lane; re-keyed by name.
  [80, "BoundedShellLookups", BoundedShellLookupsShared],
  // Released as 59 on main and 63, 66, 68, 72, 73, 74, 75, 78 and 79 on custom-local; re-keyed by name.
  [81, "BobExecutionAdmission", BobExecutionAdmission],
  // Upstream's 80, placed after the lane migrations. Re-keyed by name.
  [82, "ScheduledTaskThreadMode", Migration0082],
  [83, "ProjectionMessageSearchText", UpstreamMigration0083],
  [84, "TurnItemConversationIndex", UpstreamMigration0084],
  [85, "CommandReadIndexes", UpstreamMigration0085],
  [86, "LastExecutedRunIndex", UpstreamMigration0086],
  [87, "TurnItemCounts", UpstreamMigration0087],
  [88, "QueuedTurnInputIndex", UpstreamMigration0088],
  [89, "ProjectionProjectsCustomTitle", UpstreamMigration0089],
  [90, "TurnItemTypeStatusIndex", UpstreamMigration0090],
  [91, "ShellThreadReadIndexes", UpstreamMigration0091],
  [92, "AuthConnectDevices", Migration0092],
  [93, "AuthConnectDeniedRequests", Migration0093],
  [94, "QueuedTurnInputIndexJsonValid", Migration0094],
  [95, "ProviderTurnAttemptIndex", Migration0095],
  [96, "TurnItemMessageOrdinalIndex", Migration0096],
  [97, "TurnItemInlineWorkOutput", Migration0097],
  [98, "RepairStaleTitleRegeneration", Migration0098],
  [99, "BobExecutionPublications", BobExecutionPublications],
  [100, "IssueTrackerBindings", IssueTrackerBindings],
  [101, "ActiveShellIndexIndexes", ActiveShellIndexIndexes],
  [102, "BackgroundRecoveryIndexes", BackgroundRecoveryIndexes],
  [103, "TurnStartReadIndexes", Migration0103],
  [104, "DelegatedTaskReadIndexes", Migration0104],
  [105, "ThreadItemCounts", Migration0105],
  [106, "IssueTrackerAdditionalScopes", Migration0106],
  [107, "ProjectionProjectsTrackedFolders", Migration0107],
  [108, "TaskFolders", Migration0108],
  [109, "WorktreePathKeyIndex", Migration0109],
  [110, "DeferredSlashCommandIndex", Migration0110],
  [111, "AgentFeedback", Migration0111],
  [112, "IssueTrackerAccounts", Migration0112],
  [113, "Workflows", Migration0113],
  [114, "SupersededRunAttemptIndex", Migration0114],
  [115, "LayoutCommandApprovals", Migration0115],
  [116, "WorkflowSkippedRuns", Migration0116],
  [117, "WorkflowRunIndexes", Migration0117],
  [118, "WorkflowRunTags", Migration0118],
  [119, "ForkHistoryMembership", Migration0119],
  [120, "WorkflowMailSender", Migration0120],
  [121, "WorkflowPools", Migration0121],
  [122, "WorkflowRunSubject", Migration0122],
  [123, "PeerLinkReachabilityErrors", Migration0123],
  // Upstream's 121 and 122, placed after the lane migrations. Re-keyed by name.
  [124, "AgentFeedbackErrorCode", Migration0124],
  [125, "WorkflowOpenedRunReceipts", Migration0125],
  [126, "WorkflowRunTagIndex", Migration0126],
  [127, "PullRequestThreadIndex", Migration0127],
  [128, "WorkflowRunReferenceLookup", Migration0128],
  [129, "ScheduledTaskPendingOutcome", Migration0129],
  [130, "ScheduledRunPromptIndex", Migration0130],
  [131, "RunRestartContinuationIndex", Migration0131],
  [132, "PendingSettleScripts", Migration0132],
  [133, "CleanMessageSearchIndex", Migration0133],
  [134, "WorkflowRunResultPreviews", Migration0134],
  [135, "DropCommandReceiptSequenceIndex", Migration0135],
  [136, "StripStoredToolOutputImageBytes", Migration0136],
  [137, "RefreshLinkLabelSearchText", Migration0137],
  [138, "ScheduledTaskGateScript", Migration0138],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const FIRST_V2_MIGRATION_ID = 55;

export function skippedV2Migrations(
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  throughId?: number,
): string[] {
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.id));
  const recordedNames = new Map(recorded.map((row) => [row.id, row.name]));
  return migrationManifest.flatMap(([id, name]) => {
    if (
      id < FIRST_V2_MIGRATION_ID ||
      id > latestRecordedId ||
      (throughId !== undefined && id > throughId)
    )
      return [];
    const recordedName = recordedNames.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

// Migrators skip ids up to the highest recorded; reject collisions that would skip V2 schema.
const assertV2MigrationsCanRun = Effect.fn("assertV2MigrationsCanRun")(function* (
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const skipped = skippedV2Migrations(
    recorded.map((row) => ({ id: row.migration_id, name: row.name })),
    throughId,
  );
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
  if (skipped.length === 0) return;
  return yield* new Migrator.MigrationError({
    kind: "BadState",
    message: `This database's migration history would skip required schema migrations: ${skipped.join(", ")}. The migrator skips every id up to the highest recorded id (${latestRecordedId}), regardless of name. It was probably written by a different build. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
  });
});

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

// Mirrors the Migrator, which runs only ids above the highest recorded, plus the V2-preview reconciliation.
export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null; readonly previewRows: number }>`
    SELECT
      MAX(migration_id) AS latestId,
      SUM(name = 'OrchestrationV2' AND migration_id IN (53, 54)) AS previewRows
    FROM effect_sql_migrations
  `;
  const row = rows[0];
  return (row?.latestId ?? 0) < latestMigrationId || (row?.previewRows ?? 0) > 0;
});

const run = Migrator.make({});

/**
 * Historic lane migrations whose effects are baked into existing profiles but
 * which the manifest no longer carries. Their ledger rows are safe to drop;
 * any OTHER unknown name is a foreign migration (another checkout's code) and
 * is left untouched so downstream collision checks stay loud.
 */
const retiredLaneMigrations = new Set([
  "RepairCustomLocalMigrationSchema",
  "RepairCustomLocalProjectionIndexes",
  "OrchestrationV2Events",
  // The fork's v1 external thread import, superseded by upstream's v2 importer.
  "ExternalThreadImports",
  "ExternalThreadImportEnvironments",
  // Early lane migrations recorded at 19, and twice at 29/30, before upstream
  // claimed those ids for index migrations (T3CODE-34).
  "ProjectionThreadsWorktreeMetadata",
  "CanonicalizeModelSelectionProviderInstanceIds",
]);

/**
 * Migrations from the renumbering era onward are written re-runnable
 * (guarded column adds, CREATE INDEX IF NOT EXISTS), so the reconciler may
 * backfill them. Older migrations predate every renumbered ledger and must
 * never be re-executed, except the ones below.
 */
const firstRerunnableMigrationId = 33;

/**
 * Older migrations that only CREATE INDEX IF NOT EXISTS, so re-running them is safe; retired lane
 * rows left them unapplied by name on GMACKO profiles. Each lists the tables it indexes: upstream's
 * DropUnusedV1Projections (63) drops some, and an index on a dropped table is recorded without
 * running.
 */
const rerunnableIndexMigrations = new Map<string, ReadonlyArray<string>>([
  ["ProjectionSnapshotLookupIndexes", ["projection_projects", "projection_threads"]],
  [
    "ProjectionThreadDetailOrderingIndexes",
    ["projection_thread_activities", "projection_thread_messages"],
  ],
  ["ProjectionThreadShellArchiveIndexes", ["projection_threads"]],
]);

const isRerunnable = (id: number, name: string) =>
  id >= firstRerunnableMigrationId || rerunnableIndexMigrations.has(name);

const indexedTablesExist = Effect.fn("indexedTablesExist")(function* (name: string) {
  const tables = rerunnableIndexMigrations.get(name);
  if (tables === undefined) return true;
  const sql = yield* SqlClient.SqlClient;
  const present = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND ${sql.in("name", tables)}
  `;
  return present.length === tables.length;
});

/**
 * The migrator skips every id at or below the highest recorded one, so lane migrations renumbered
 * around upstream ids would be silently skipped. Reconcile by NAME first: re-key moved rows, drop
 * retiredLaneMigrations rows (schema stays), keep other unknown names, run re-runnable "holes".
 * Aligned ledgers write nothing.
 */
export const reconcileMigrationLedger = Effect.fn("reconcileMigrationLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledgerTables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledgerTables.length === 0) return [];
  const rows = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
    readonly created_at: string;
  }>`SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id`;
  const manifestIdByName = new Map<string, number>(
    migrationEntries.map(([id, name]) => [name, id]),
  );
  const aligned = rows.every((row, index) => {
    const manifestId = manifestIdByName.get(row.name);
    if (manifestId === undefined) return !retiredLaneMigrations.has(row.name);
    return manifestId === row.migration_id && rows.findIndex((o) => o.name === row.name) === index;
  });
  if (aligned) return [];

  const foreignRows = rows.filter(
    (row) => !manifestIdByName.has(row.name) && !retiredLaneMigrations.has(row.name),
  );
  const foreignIds = new Set(foreignRows.map((row) => row.migration_id));
  const appliedAtByName = new Map<string, string>();
  for (const row of rows) {
    if (manifestIdByName.has(row.name) && !appliedAtByName.has(row.name)) {
      appliedAtByName.set(row.name, row.created_at);
    }
  }
  const highestAppliedId = migrationEntries.reduce(
    (highest, [id, name]) => (appliedAtByName.has(name) && id > highest ? id : highest),
    0,
  );
  const wantsSlot = (id: number, name: string) =>
    appliedAtByName.has(name) || (isRerunnable(id, name) && id < highestAppliedId);
  if (migrationEntries.some(([id, name]) => wantsSlot(id, name) && foreignIds.has(id))) {
    yield* Effect.logWarning(
      "Migration ledger has foreign rows on manifest slots; leaving it untouched",
    ).pipe(Effect.annotateLogs({ foreign: foreignRows.map((r) => `${r.migration_id}_${r.name}`) }));
    return [];
  }

  const dropped = rows
    .filter((row) => retiredLaneMigrations.has(row.name))
    .map((row) => `${row.migration_id}_${row.name}`);
  const backfilled: Array<readonly [number, string]> = [];

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM effect_sql_migrations`;
      for (const row of foreignRows) {
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${row.migration_id}, ${row.name}, ${row.created_at})
        `;
      }
      for (const [id, name, migration] of migrationEntries) {
        const appliedAt = appliedAtByName.get(name);
        if (appliedAt !== undefined) {
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name, created_at)
            VALUES (${id}, ${name}, ${appliedAt})
          `;
        } else if (isRerunnable(id, name) && id < highestAppliedId) {
          if (!(yield* indexedTablesExist(name))) {
            yield* sql`
              INSERT INTO effect_sql_migrations (migration_id, name, created_at)
              VALUES (${id}, ${name}, CURRENT_TIMESTAMP)
            `;
            continue;
          }
          // Same failure contract as Migrator's own runner.
          yield* Effect.catch(migration, (cause) =>
            Effect.die(
              new Migrator.MigrationError({
                cause,
                kind: "Failed",
                message: `Migration "${id}_${name}" failed`,
              }),
            ),
          );
          backfilled.push([id, name]);
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name, created_at)
            VALUES (${id}, ${name}, CURRENT_TIMESTAMP)
          `;
        }
      }
    }),
  );
  yield* Effect.log("Reconciled migration ledger").pipe(
    Effect.annotateLogs({ dropped, backfilled: backfilled.map(([id, name]) => `${id}_${name}`) }),
  );
  return backfilled;
});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const hasPending = yield* hasPendingMigrations();
  if (hasPending) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  // Re-key lane rows by name before upstream checks the V2 ledger.
  const reconciledMigrations = yield* reconcileMigrationLedger();
  const includesV2 =
    toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID;
  // The reconcile takes the write lock; CLI startup must not contend with the server for a no-op.
  const previewMigrations = includesV2 && hasPending ? yield* reconcileV2PreviewMigration() : [];
  if (includesV2) {
    yield* assertV2MigrationsCanRun(toMigrationInclusive);
  }
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  const [latest] =
    ledger.length === 0
      ? []
      : yield* sql<{
          readonly id: number | null;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  const latestRecordedId = latest?.id ?? 0;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [
    ...reconciledMigrations,
    ...previewMigrations,
  ];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, { current: index + 1, total: pending.length });
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of ${pending.length})`,
        ).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executedMigrations;
});
