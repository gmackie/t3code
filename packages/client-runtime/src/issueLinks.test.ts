import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { mayContainStandaloneIssueLink, resolveIssueLinkTarget } from "./issueLinks.ts";

const project = (id: string, repository: string, origin?: string) =>
  ({
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("env"),
    repositoryIdentity: {
      canonicalKey: `github.com/${repository}`,
      provider: SourceControlProviderKind.make("github"),
      displayName: repository,
      owner: repository.split("/")[0],
      name: repository.split("/")[1],
      ...(origin ? { origin: { canonicalKey: `github.com/${origin}`, displayName: origin } } : {}),
    },
  }) as never;

describe("resolveIssueLinkTarget", () => {
  const projects = [project("p1", "acme/api"), project("p2", "acme/web")];

  it.each([
    {
      name: "reads an issue through the project bound to its repository",
      url: "https://github.com/acme/web/issues/7",
      expected: { projectId: "p2", scope: "acme/web", key: "7" },
    },
    {
      name: "lends a project on the same host to a repository no project is bound to",
      url: "https://github.com/other/repo/issues/9",
      expected: { projectId: "p1", scope: "other/repo", key: "9" },
    },
  ])("$name", ({ url, expected }) => {
    const target = resolveIssueLinkTarget({ url, projects });
    expect(target?.ref).toMatchObject({ tracker: "github", host: "github.com", ...expected });
  });

  it("reads a Linear link through the project bound to its team, else any bound to Linear", () => {
    const trackers = {
      trackers: [
        {
          tracker: IssueTrackerKind.make("linear"),
          displayName: "Linear",
          host: "linear.app",
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
          connected: true,
          account: "julius",
          detail: null,
          workspace: "acme",
          scopes: [],
        },
      ],
      bindings: {
        [ProjectId.make("p1")]: { tracker: IssueTrackerKind.make("linear"), scope: "API" },
        [ProjectId.make("p2")]: {
          tracker: IssueTrackerKind.make("linear"),
          scope: "WEB",
          additionalScopes: ["DOCS"],
        },
      },
    };
    const resolve = (url: string) => resolveIssueLinkTarget({ url, projects, trackers });
    expect(resolve("https://linear.app/acme/issue/WEB-17/fix-it")?.ref).toEqual({
      projectId: "p2",
      tracker: "linear",
      host: "linear.app",
      scope: "WEB",
      key: "WEB-17",
    });
    expect(resolve("https://linear.app/acme/issue/DOCS-4")?.ref).toMatchObject({
      projectId: "p2",
      scope: "DOCS",
    });
    expect(resolve("https://linear.app/acme/issue/OPS-3")?.ref).toMatchObject({
      projectId: "p1",
      scope: "OPS",
      key: "OPS-3",
    });
    expect(resolve("https://linear.app.evil.example/acme/issue/WEB-17")).toBeNull();
    // Team keys repeat across workspaces; only the connected one's links are its issues.
    expect(resolve("https://linear.app/othercorp/issue/WEB-17")).toBeNull();
    expect(
      resolveIssueLinkTarget({ url: "https://linear.app/acme/issue/WEB-17", projects }),
    ).toBeNull();

    // A second account reaches its own workspace, through only the projects bound with it.
    const accountId = IssueTrackerAccountId.make("second");
    const [p1, p2] = [ProjectId.make("p1"), ProjectId.make("p2")];
    const both = (url: string) =>
      resolveIssueLinkTarget({
        url,
        projects,
        trackers: {
          ...trackers,
          accounts: [{ ...trackers.trackers[0]!, accountId, workspace: "othercorp" }],
          bindings: { [p1]: trackers.bindings[p1]! },
          accountBindings: { [p2]: { ...trackers.bindings[p2]!, accountId } },
        },
      })?.ref.projectId;
    expect([
      both("https://linear.app/othercorp/issue/WEB-17"),
      both("https://linear.app/acme/issue/WEB-17"),
    ]).toEqual(["p2", "p1"]);
  });

  it("keeps accounts with the same workspace and team on their own Linear servers", () => {
    const linear = {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
      connected: true,
      account: "julius",
      detail: null,
      workspace: "gmacko",
      scopes: [],
    };
    const bindings = {
      [ProjectId.make("p1")]: { tracker: IssueTrackerKind.make("linear"), scope: "CREA2" },
    };
    const url = "https://tasks.gmac.io/gmacko/issue/CREA2-9";
    const pointed = resolveIssueLinkTarget({
      url,
      projects,
      trackers: { trackers: [{ ...linear, webHost: "tasks.gmac.io" }], bindings },
    });
    expect(pointed?.ref).toEqual({
      projectId: "p1",
      tracker: "linear",
      host: "linear.app",
      scope: "CREA2",
      key: "CREA2-9",
    });
    // A server not pointed there, or an older one that does not say, leaves it an ordinary link.
    expect(
      resolveIssueLinkTarget({ url, projects, trackers: { trackers: [linear], bindings } }),
    ).toBeNull();

    const accountId = IssueTrackerAccountId.make("second");
    const resolve = (link: string, preferredProjectId: string, webHost = "tasks.gmac.io") =>
      resolveIssueLinkTarget({
        url: link,
        projects,
        preferredProjectId,
        trackers: {
          trackers: [linear],
          accounts: [{ ...linear, accountId, webHost }],
          bindings,
          accountBindings: {
            [ProjectId.make("p2")]: { tracker: linear.tracker, scope: "CREA2", accountId },
          },
        },
      })?.ref;
    expect(resolve(url, "p1")).toMatchObject({ projectId: "p2", host: "linear.app" });
    expect(resolve("https://linear.app/gmacko/issue/CREA2-9", "p2")?.projectId).toBe("p1");
    expect(
      resolve("http://localhost:4000/gmacko/issue/CREA2-9", "p1", "localhost:4000")?.projectId,
    ).toBe("p2");
    expect(
      resolve("http://localhost:4001/gmacko/issue/CREA2-9", "p2", "localhost:4000"),
    ).toBeUndefined();
  });

  it.each([
    "https://github.com.evil.example/acme/web/issues/7",
    "https://github.com/acme/web/pull/7",
  ])("leaves %s an ordinary link", (url) => {
    expect(resolveIssueLinkTarget({ url, projects })).toBeNull();
  });
});

describe("mayContainStandaloneIssueLink", () => {
  it.each([
    ["[issue](https://linear.app/acme/issue/WEB-17)", true],
    ["[issue](https://tasks.gmac.io/gmacko/issue/CREA2-9)", true],
    ["[issue](http://localhost:4000/gmacko/issue/CREA2-9)", true],
    ["[issue](https://github.com/acme/web/issues/7)", false],
    ["[docs](https://example.com/acme/issue/tracker)", false],
  ])("classifies %s as %s", (text, expected) => {
    expect(mayContainStandaloneIssueLink(text)).toBe(expected);
  });
});
