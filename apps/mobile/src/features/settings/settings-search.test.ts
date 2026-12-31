import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [
      { id: "account", label: "T3 Account" },
      { id: "SettingsEnvironments", label: "Environments" },
      { id: "SettingsGmackoPortal", label: "Machines" },
    ],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Chat" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  { title: "Preferences", rows: [{ id: "SettingsOrganization", label: "General" }] },
  {
    title: "Code",
    rows: [
      { id: "SettingsProjectOverview", label: "Projects" },
      { id: "SettingsWorktrees", label: "Worktrees" },
    ],
  },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
  { rows: [{ id: "SettingsLabs", label: "Labs" }] },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "machines", expected: [["Connections", ["Machines"]]] },
    { query: "gmacko portal", expected: [["Connections", ["Machines"]]] },
    { query: "tool disclosure", expected: [["Connections", ["Machines"]]] },
    { query: "oauth", expected: [["Connections", ["Machines"]]] },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "vibration", expected: [["Interface", ["Chat"]]] },
    { query: "haptics", expected: [["Interface", ["Chat"]]] },
    { query: "guest links", expected: [[null, ["Labs"]]] },
    { query: "workflows", expected: [[null, ["Labs"]]] },
    { query: "skipped runs", expected: [[null, ["Labs"]]] },
    { query: "mcp gateway", expected: [[null, ["Labs"]]] },
    { query: "simlock", expected: [[null, ["Labs"]]] },
    { query: "workers ai", expected: [[null, ["Labs"]]] },
    { query: "opening threads", expected: [["Interface", ["Chat"]]] },
    { query: "read aloud", expected: [["Interface", ["Voice"]]] },
    { query: "linear server url", expected: [["Server settings", ["Source control & issues"]]] },
    { query: "unarchive project", expected: [["Code", ["Projects"]]] },
    { query: "automatic updates", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "status checks", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "compact idle threads", expected: [["Server settings", ["Provider accounts"]]] },
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
    { query: "boring sidebar", expected: [["Preferences", ["General"]]] },
    { query: "fast worktree checkout", expected: [["Code", ["Worktrees"]]] },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });
});
