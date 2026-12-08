import { describe, expect, it } from "vite-plus/test";

import { deriveLayout, deriveWorkspacePaneLayout, nativeInspectorColumnWidth } from "./layout";

describe("native workspace sizing", () => {
  it.each([
    { width: 669, height: 951, hasHinge: true, nativeWorkspace: true, overlay: true },
    { width: 669, height: 951, hasHinge: false, nativeWorkspace: true, overlay: false },
  ])(
    "overlays only a native unfolded portrait Duo sidebar: %j",
    ({ overlay, nativeWorkspace, ...size }) => {
      const nativeMetrics = {
        ...size,
        horizontalSizeClass: "regular" as const,
        verticalBarEdge: "none" as const,
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [],
      };
      const layout = deriveLayout({ ...size, nativeMetrics, nativeWorkspace });
      expect(layout.variant === "medium").toBe(overlay);
      expect(layout.listPaneWidth).toBe(overlay ? 350 : size.width === 951 ? 304 : 280);
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: size.width,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: false,
          }).contentPaneWidth,
        ).toBe(
          !overlay && primarySidebarPreferredVisible
            ? size.width - (layout.listPaneWidth ?? 0)
            : size.width,
        );
      }
    },
  );

  it.each([
    { width: 600, horizontalSizeClass: "regular" as const, split: true },
    { width: 599, horizontalSizeClass: "regular" as const, split: false },
    { width: 715, horizontalSizeClass: "compact" as const, split: false },
  ])("respects UIKit collapse and native column minimums: %j", ({ split, ...size }) => {
    const nativeMetrics = {
      ...size,
      height: 800,
      verticalBarEdge: "none" as const,
      safeArea: { top: 32, bottom: 20, left: 0, right: 0 },
      reservedRegions: [],
    };
    expect(
      deriveLayout({ ...nativeMetrics, nativeMetrics, nativeWorkspace: true }).usesSplitView,
    ).toBe(split);
  });
});

describe("width classes", () => {
  it.each([
    { width: 599, height: 900, variant: "compact" },
    { width: 600, height: 900, variant: "medium" },
    { width: 720, height: 900, variant: "expanded" },
    { width: 900, height: 599, variant: "compact" },
  ] as const)("classes a window without native columns by size: %j", ({ variant, ...size }) => {
    expect(deriveLayout(size).variant).toBe(variant);
  });
});

describe("deriveWorkspacePaneLayout", () => {
  it.each([
    { width: 669, height: 951, inset: 0, scale: 1.49, hasColumn: true },
    { width: 951, height: 669, inset: 76, scale: 1, hasColumn: true },
    { width: 669, height: 951, inset: 90, scale: 1, hasColumn: false },
    { width: 951, height: 669, inset: 76, scale: 1.5, hasColumn: false },
  ])(
    "fits a thread and review inside the Duo safe area at $width pt and text scale $scale",
    ({ width, height, inset, scale, hasColumn }) => {
      const nativeMetrics = {
        width,
        height,
        hasHinge: true,
        horizontalSizeClass: "regular" as const,
        verticalBarEdge: inset > 0 ? ("left" as const) : ("none" as const),
        safeArea: { top: 24, bottom: 20, left: inset, right: 0 },
        reservedRegions: [],
      };
      const layout = deriveLayout({
        width,
        height,
        nativeMetrics,
        nativeWorkspace: true,
        fontScale: scale,
      });
      const panes = deriveWorkspacePaneLayout({
        layout,
        viewportWidth: width,
        horizontalSafeArea: inset,
        nativeWorkspace: true,
        nativeInspectorWidth: nativeInspectorColumnWidth({
          viewportWidth: width,
          horizontalSafeArea: inset,
          fraction: 0.4,
        }),
        minimumMainWidth: 320,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
      });
      expect(panes.auxiliaryPaneVisible).toBe(hasColumn);
      if (scale >= 1.5) expect(panes.primarySidebarWhenExpanded).toBe(false);
    },
  );

  it("resizes the inspector into the space released by the sidebar", () => {
    const panes = deriveWorkspacePaneLayout({
      layout: deriveLayout({ width: 800, height: 900 }),
      viewportWidth: 800,
      horizontalSafeArea: 28,
      minimumMainWidth: 320,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: true,
      auxiliaryPanePreferredWidth: 440,
    });
    expect(panes).toMatchObject({ primarySidebarVisible: false, auxiliaryPaneWidth: 440 });
  });

  it.each([
    { width: 1_194, height: 834, horizontalSafeArea: 0, fraction: 0.4, suppressed: false },
    { width: 1_032, height: 1_376, horizontalSafeArea: 0, fraction: 0.4, suppressed: true },
  ])(
    "steps the sidebar aside for the native inspector only when the page gets too narrow ($width wide)",
    ({ width, height, horizontalSafeArea, fraction, suppressed }) => {
      const layout = deriveLayout({ width, height });
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: width,
            horizontalSafeArea,
            nativeWorkspace: true,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: true,
            nativeInspectorWidth: nativeInspectorColumnWidth({
              viewportWidth: width,
              horizontalSafeArea,
              fraction,
            }),
          }),
        ).toMatchObject({
          primarySidebarVisible: primarySidebarPreferredVisible && !suppressed,
          primarySidebarSuppressedByAuxiliary: primarySidebarPreferredVisible && suppressed,
          auxiliaryPaneVisible: true,
        });
      }
    },
  );
});
