import { type GmackoChangelogManifest } from "@t3tools/contracts/gmackoChangelog";
import { encodeGmackoChangelogManifest } from "@t3tools/shared/gmackoChangelog";
import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("preserves version and threshold comparisons mixed with HTML", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Warn on Node < 24\n- Allow files > 1 MB\n- <b>Fix</b> flags",
      "1.2.3",
      "latest",
    );
    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: ["Fix flags", "Allow files > 1 MB", "Warn on Node < 24"],
        totalItems: 3,
      },
    ]);
  });

  it("shows the newest changes and counts all real changes", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.0.36-nightly.20260828.1213",
          releasedAt: "2026-08-28",
          items: [
            "fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
            "fix(web): keep long task drawers usable on small screens by @human in #8313",
            "fix: eighth change",
            "fix: seventh change",
            "fix: sixth change",
            "fix: fifth change",
            "fix: fourth change",
            "fix: third change",
          ],
          totalItems: 10,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Newer fix", "Older fix"], totalItems: 2 }],
      omittedReleaseCount: 0,
    });
  });

  it("reads a generated summary as a note and skips the folded full list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/pingdotgg/t3code/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });
  it("shows the newest GMACKO release changes and skips nested commits", () => {
    const pulls = Array.from({ length: 10 }, (_, index) => {
      const number = 180 - index;
      return `<li><a href="https://git.forgegraf.com/gmackie/t3code/pulls/${number}">PR ${number}</a>: change ${number}</li>`;
    });
    pulls[1] = `<li><a href="https://git.forgegraf.com/gmackie/t3code/pulls/179">PR 179</a>: change 179
<ul><li>nested commit (<code>abc1234</code>)</li></ul>
</li>`;
    const note = [
      "<h2>GMACKO changes</h2>",
      "<ul>",
      ...pulls,
      "</ul>",
      '<p>Includes upstream nightly <a href="https://github.com/pingdotgg/t3code/releases/tag/v0.1.12-nightly.20261123.5138"><code>v0.1.12-nightly.20261123.5138</code></a>.</p>',
      '<p><strong>Full Changelog</strong>: <a href="https://github.com/gmackie/t3code/compare/old...new">old...new</a></p>',
    ].join("\n");

    const result = normalizeDesktopUpdateReleaseNotes(note, "0.1.11-gmacko.202611241020", "gmacko");

    expect(result.releaseNotes).toEqual([
      {
        version: "0.1.11-gmacko.202611241020",
        releasedAt: "2026-11-24",
        items: [180, 179, 178, 177, 176, 175, 174, 173].map(
          (number) => `**PR ${number}** change ${number}`,
        ),
        totalItems: 10,
        footer: "Includes upstream nightly v0.1.12-nightly.20261123.5138.",
      },
    ]);
    expect(result.omittedReleaseCount).toBe(0);
  });

  it("reads a GMACKO manifest when the release body still carries one", () => {
    const manifest: GmackoChangelogManifest = {
      schemaVersion: 1,
      version: "0.1.11-gmacko.202611221423",
      sha: "abc1234def",
      previousTag: "v0.1.11-gmacko.202611201200",
      upstreamBaseSha: "deadbeef",
      upstreamNightlyTag: null,
      changes: [
        {
          kind: "pr",
          number: 151,
          title: "pin a dependency",
          sha: "a",
          commits: [],
          omittedCommits: 0,
        },
        { kind: "commit", sha: "b", subject: "fix: direct lane commit" },
      ],
    };

    const result = normalizeDesktopUpdateReleaseNotes(
      `## GMACKO changes\n\n- [PR 151](https://example.com/151): pin a dependency\n\n${encodeGmackoChangelogManifest(manifest)}\n`,
      "0.1.11-gmacko.202611221423",
      "gmacko",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "0.1.11-gmacko.202611221423",
        releasedAt: "2026-11-22",
        items: ["**PR 151** pin a dependency", "fix: direct lane commit"],
        totalItems: 2,
        footer: "Includes upstream main up to deadbee.",
      },
    ]);
  });

  it("keeps an empty GMACKO release visible", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "## GMACKO changes\n\nNo fork changes since the previous build.\n",
      "0.1.11-gmacko.202611010900",
      "gmacko",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "0.1.11-gmacko.202611010900",
        releasedAt: "2026-11-01",
        items: ["No fork changes since the previous build."],
        totalItems: 1,
      },
    ]);
  });
});
