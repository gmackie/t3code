import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  issueTrackerBindingFor,
  issueTrackerCredentialFields,
  issueTrackerCredentialHelpUrl,
} from "./issueTrackers.ts";

describe("issueTrackerCredentialFields", () => {
  const server = {
    key: "serverUrl",
    label: "Server URL",
    placeholder: null,
    defaultValue: "https://default.example/graphql",
  };

  it("uses the server default on a new account or when clearing a saved override", () => {
    for (const drafts of [{}, { serverUrl: "  " }]) {
      expect(issueTrackerCredentialFields([server], drafts)).toEqual({
        missing: undefined,
        fields: undefined,
      });
    }
  });

  it("trims the override and sends only advertised fields", () => {
    const drafts = { serverUrl: " https://issues.example/graphql ", other: "unused" };
    expect(issueTrackerCredentialFields([server], drafts).fields).toEqual({
      serverUrl: "https://issues.example/graphql",
    });
  });

  it("does not direct someone setting up another server to mint a Linear key", () => {
    const credential = {
      fields: [server],
      label: "API key",
      helpUrl: "https://linear.app/settings",
    };
    expect(issueTrackerCredentialHelpUrl(credential, {})).toBe(credential.helpUrl);
    expect(
      issueTrackerCredentialHelpUrl(credential, { serverUrl: "https://tasks.example" }),
    ).toBeNull();
  });

  it("still requires the Jira site and email", () => {
    const site = { key: "site", label: "Site", placeholder: null };
    const email = { key: "email", label: "Email", placeholder: null };
    expect(issueTrackerCredentialFields([site, email], {}).missing).toBe(site);
    expect(
      issueTrackerCredentialFields([site, email], { site: "jira.example", email: " " }).missing,
    ).toBe(email);
  });
});

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});
