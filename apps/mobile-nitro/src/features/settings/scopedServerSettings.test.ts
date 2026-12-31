import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import {
  clampAutoSettleDays,
  parseWorkflowSkippedRunsKept,
  planAutoSettleSettingsSync,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  toggleSettingsEnvironment,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";

function makeConfig(overrides: Partial<ServerSettings> = {}): ServerConfig {
  return {
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides },
    providers: [],
    environment: {
      environmentId: EnvironmentId.make("env-a"),
      label: "Mac",
      serverVersion: "1.0.0",
      platform: { os: "darwin", arch: "arm64" },
      capabilities: {},
    },
  } as unknown as ServerConfig;
}

describe("scopedServerSettings", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const proj1 = ProjectId.make("proj-1");

  it("plans project-scoped overrides and clears them back to environment defaults", () => {
    const envs = [
      {
        environmentId: envA,
        label: "Studio",
        serverConfig: makeConfig({
          branchNamingMode: "static",
          branchNamePrefix: "t3/",
          projectSettingsOverrides: {
            [proj1]: { branchNamePrefix: "feat/" },
          },
        }),
      },
    ];
    const targets = resolveMobileSettingsTargets(envs, [{ environmentId: envA, id: proj1 }]);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.settings.branchNamePrefix).toBe("feat/");
    expect(targets[0]?.sources.branchNamePrefix).toBe("project");

    const patchWrites = planMobileScopedSettingsPatch(targets, true, {
      branchNameInstructions: "Use ticket IDs",
    });
    expect(patchWrites).toEqual([
      {
        environmentId: envA,
        patch: {
          projectSettingsOverrides: {
            [proj1]: { branchNamePrefix: "feat/", branchNameInstructions: "Use ticket IDs" },
          },
        },
      },
    ]);

    const clearWrites = planMobileScopedSettingsClear(targets, ["branchNamePrefix"]);
    expect(clearWrites).toEqual([
      {
        environmentId: envA,
        patch: {
          projectSettingsOverrides: {
            [proj1]: null,
          },
        },
      },
    ]);
  });

  it("detects mixed settings and cross-environment auto-settle mismatches", () => {
    const envs = [
      {
        environmentId: envA,
        label: "Mac",
        serverConfig: makeConfig({
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: 7,
        }),
      },
      {
        environmentId: envB,
        label: "Linux",
        serverConfig: makeConfig({
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: 14,
        }),
      },
    ];
    const targets = resolveMobileSettingsTargets(envs, null);
    expect(uniformMobileSetting(targets, "sidebarAutoSettleOnMerge")).toBe(true);
    expect(uniformMobileSetting(targets, "sidebarAutoSettleAfterDays")).toBeNull();

    const sync = planAutoSettleSettingsSync(
      { environmentId: envA, projectId: null, settings: targets[0]!.settings },
      targets.map((t) => ({
        environmentId: t.environment.environmentId,
        projectId: t.projectId,
        label: t.environment.label,
        settings: t.settings,
      })),
    );
    expect(sync.patch).toEqual({ sidebarAutoSettleAfterDays: 7, sidebarAutoSettleOnMerge: true });
    expect(sync.mismatches.map((m) => m.label)).toEqual(["Linux"]);
  });

  it("accepts the skipped run limits and rejects malformed history counts instead of clearing history", () => {
    expect(parseWorkflowSkippedRunsKept("0")).toBe(0);
    expect(parseWorkflowSkippedRunsKept(" 24 ")).toBe(24);
    expect(parseWorkflowSkippedRunsKept(String(MAX_WORKFLOW_SKIPPED_RUNS_KEPT))).toBe(
      MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
    );
    for (const input of [
      "",
      "  ",
      "-1",
      "0.5",
      "1e2",
      "23a",
      String(MAX_WORKFLOW_SKIPPED_RUNS_KEPT + 1),
    ]) {
      expect(parseWorkflowSkippedRunsKept(input)).toBeNull();
    }
  });

  it("toggles environment filter and clamps auto-settle days", () => {
    const available = [{ environmentId: envA }, { environmentId: envB }];
    const toggled = toggleSettingsEnvironment(null, available, envA);
    expect(toggled ? [...toggled] : null).toEqual([envB]);
    expect(toggleSettingsEnvironment(toggled, available, envA)).toBeNull();
    expect(clampAutoSettleDays(0)).toBe(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS);
    expect(clampAutoSettleDays(999)).toBe(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS);
    expect(clampAutoSettleDays(14.4)).toBe(14);
  });
});
