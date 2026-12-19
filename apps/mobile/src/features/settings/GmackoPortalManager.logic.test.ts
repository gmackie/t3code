import { describe, expect, it } from "vite-plus/test";

import { portalTools } from "./GmackoPortalManager.logic";

const connection = {
  id: "mail",
  label: "Mail",
  enabled: true,
  tools: ["find", "send", "delete"],
  pausedTools: ["delete"],
  eligibleTools: ["find"],
  effects: { find: "read", send: "write", delete: "destructive" },
} as const;

describe("portal tool disclosure", () => {
  it("keeps policy restrictions separate from pauses so only an explicit pause can be resumed", () => {
    expect(portalTools({ canManageTools: true }, connection)).toEqual([
      { name: "find", effect: "read", availability: "available", enabled: true },
      { name: "send", effect: "write", availability: "restricted", enabled: true },
      { name: "delete", effect: "destructive", availability: "paused", enabled: false },
    ]);
  });

  it("never offers a tool change for a read-only grant, disabled connection or older portal", () => {
    const { pausedTools: _, ...legacy } = connection;
    const admin = { canManageTools: true };
    expect(portalTools({}, connection).every((tool) => tool.enabled === null)).toBe(true);
    expect(
      portalTools(admin, { ...connection, enabled: false }).every((tool) => tool.enabled === null),
    ).toBe(true);
    expect(portalTools(admin, legacy).every((tool) => tool.enabled === null)).toBe(true);
  });
});
