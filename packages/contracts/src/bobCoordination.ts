import * as Schema from "effect/Schema";
import { ModelSelection } from "./modelSelection.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RuntimeMode } from "./providerPolicy.ts";
export type * from "./bob/types.generated.ts";

export const BobOperationInput = Schema.Struct({
  operation: Schema.String,
  input: Schema.Unknown,
  idempotencyKey: Schema.optional(Schema.String),
});
export type BobOperationInput = typeof BobOperationInput.Type;
export class BobCoordinationError extends Schema.TaggedError<BobCoordinationError>()(
  "BobCoordinationError",
  {
    code: Schema.String,
    status: Schema.Number,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}
export const BobExecutionTarget = Schema.Struct({
  environmentId: Schema.String,
  projectId: Schema.String,
  repository: Schema.Struct({ integrationId: Schema.String, repositoryId: Schema.String }),
});
export const BobIssueProject = Schema.Struct({
  integrationId: Schema.String,
  workspaceId: Schema.String,
  teamId: Schema.String,
  projectId: Schema.String,
});
export const BobProjectBinding = Schema.Struct({
  target: BobExecutionTarget,
  issueProject: BobIssueProject,
});
export type BobProjectBinding = typeof BobProjectBinding.Type;
export const BobPublicationGrant = Schema.Struct({
  mode: Schema.Literal("reviewed"),
  remoteUrl: TrimmedNonEmptyString,
  repository: BobExecutionTarget.fields.repository,
  branch: TrimmedNonEmptyString,
});
export type BobPublicationGrant = typeof BobPublicationGrant.Type;

const rate = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100_000_000));
const builderIdentifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/));
export const BobBuilderGrant = Schema.Struct({
  path: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/)),
  baseRevision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  payerId: builderIdentifier,
  priceId: builderIdentifier,
  currency: Schema.Literal("USD"),
  inputMicrosPerToken: rate,
  outputMicrosPerToken: rate,
  maxInputTokens: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1_047_576)),
  maxOutputTokens: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(16),
    Schema.isLessThanOrEqualTo(32_768),
  ),
  maxCostCents: rate,
  expiresAt: TrimmedNonEmptyString,
});
export type BobBuilderGrant = typeof BobBuilderGrant.Type;

export const BobBuilderUsage = Schema.Struct({
  state: Schema.Literals(["settled", "unknown", "conflict"]),
  currency: Schema.Literal("USD"),
  priceId: builderIdentifier,
  payerId: builderIdentifier,
  inputTokens: Schema.NullOr(Schema.Int),
  outputTokens: Schema.NullOr(Schema.Int),
  costCents: Schema.NullOr(Schema.Int),
  providerRequestId: Schema.NullOr(builderIdentifier),
});
export type BobBuilderUsage = typeof BobBuilderUsage.Type;

export const BobExecutionProfile = Schema.Struct({
  builder: Schema.optionalKey(BobBuilderGrant),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  // Legacy configuration still parses, but grants neither launch nor publication.
  subjects: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  publication: Schema.optionalKey(
    Schema.Union([Schema.Struct({ mode: Schema.Literal("disabled") }), BobPublicationGrant]),
  ),
});
export type BobExecutionProfile = typeof BobExecutionProfile.Type;

const environment = {
  contractVersion: Schema.Literal("1"),
  environmentId: TrimmedNonEmptyString,
};
export const BobProfileQuery = Schema.Struct({
  ...environment,
  target: Schema.optionalKey(BobExecutionTarget),
  executionProfileId: TrimmedNonEmptyString,
});
export interface BobProfileResult extends Schema.Schema.Type<typeof BobProfileQuery> {
  readonly storeId: string;
  readonly policyDigest: string;
  readonly publication: "disabled" | "reviewed";
  readonly enforced: boolean;
}
const identity = {
  ...environment,
  requestId: TrimmedNonEmptyString,
  attemptId: TrimmedNonEmptyString,
  executionId: TrimmedNonEmptyString,
};
export const BobControl = Schema.Struct({
  ...identity,
  threadId: TrimmedNonEmptyString,
  commandId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expiresAt: TrimmedNonEmptyString,
  action: Schema.Literals(["answer", "pause", "drain", "resume", "cancel"]),
  questionId: Schema.optionalKey(TrimmedNonEmptyString),
  answers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  checkpointId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BobControl = typeof BobControl.Type;

export interface BobExecutionStatus {
  readonly usage?: BobBuilderUsage;
  readonly contractVersion: "1";
  readonly storeId: string;
  readonly receipt: import("./bob/types.generated.ts").RecordExecutionReceiptInput | null;
  readonly admission: import("./bob/types.generated.ts").SubmitExecutionOutput;
  readonly launched: boolean;
  readonly runId: string | null;
  readonly state:
    | "admitted"
    | "running"
    | "waiting_for_input"
    | "pause_requested"
    | "draining"
    | "paused"
    | "cancel_requested"
    | "cancelled"
    | "completed"
    | "failed"
    | "unknown";
  readonly version: number;
  readonly pendingRequestIds: ReadonlyArray<string>;
  readonly checkpointId: string | null;
  readonly questions: ReadonlyArray<{
    readonly requestId: string;
    readonly questions: ReadonlyArray<{
      readonly id: string;
      readonly header: string;
      readonly question: string;
      readonly options: ReadonlyArray<{
        readonly label: string;
        readonly description: string;
        readonly value?: string;
      }>;
      readonly multiSelect?: boolean;
      readonly minSelections?: number;
      readonly required?: boolean;
      readonly allowCustomAnswer?: boolean;
    }>;
  }>;
  readonly children: ReadonlyArray<{
    readonly id: string;
    readonly threadId: string | null;
    readonly status: string;
  }>;
}
export interface BobControlResult {
  readonly contractVersion: "1";
  readonly commandId: string;
  readonly requested: BobControl["action"];
  readonly observed: BobExecutionStatus;
}

const commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
export const BobBundleQuery = Schema.Struct({
  ...identity,
  audience: TrimmedNonEmptyString,
  repository: BobExecutionTarget.fields.repository,
  baseRevision: commit,
  commitSha: commit,
  treeDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type BobBundleQuery = typeof BobBundleQuery.Type;
export const BobVerifierGrant = Schema.Struct({
  ...BobBundleQuery.fields,
  expiresAt: TrimmedNonEmptyString,
  artifactDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type BobVerifierGrant = typeof BobVerifierGrant.Type;
export interface BobBundle extends BobVerifierGrant {
  readonly bundleBase64: string;
}

export const BobLocalConfiguration = Schema.Struct({
  coordinator: Schema.optional(Schema.Struct({ baseUrl: Schema.String, authToken: Schema.String })),
  receiptCoordinator: Schema.optional(
    Schema.Struct({ baseUrl: Schema.String, authToken: Schema.String }),
  ),
  projects: Schema.Record(Schema.String, BobProjectBinding),
  executionProfiles: Schema.Record(Schema.String, BobExecutionProfile),
  verifierGrants: Schema.optionalKey(Schema.Array(BobVerifierGrant)),
});
export type BobLocalConfiguration = typeof BobLocalConfiguration.Type;
export const BobConnectionState = Schema.Struct({
  configured: Schema.Boolean,
  projects: Schema.Record(Schema.String, BobProjectBinding),
  executionProfiles: Schema.Array(Schema.String),
});
export type BobConnectionState = typeof BobConnectionState.Type;

export function planBelongsToProject(
  plan: import("./bob/types.generated.ts").GetPlanOutput["definition"],
  binding: BobProjectBinding,
): boolean {
  return (
    plan.items.length > 0 &&
    plan.items.every(
      (item) =>
        item.target.environmentId === binding.target.environmentId &&
        item.target.projectId === binding.target.projectId &&
        item.target.repository.integrationId === binding.target.repository.integrationId &&
        item.target.repository.repositoryId === binding.target.repository.repositoryId &&
        item.issue.integrationId === binding.issueProject.integrationId &&
        item.issue.workspaceId === binding.issueProject.workspaceId &&
        item.issue.teamId === binding.issueProject.teamId &&
        item.issue.projectId === binding.issueProject.projectId,
    )
  );
}
