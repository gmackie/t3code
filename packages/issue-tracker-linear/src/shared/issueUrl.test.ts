import { describe, expect, it } from "vite-plus/test";
import { isLinearShapedIssueUrl, linearApiUrl, parseLinearIssueUrl } from "./issueUrl.ts";

describe("Linear server URLs", () => {
  it("normalizes server origins and preserves explicit GraphQL endpoints", () => {
    expect(linearApiUrl(" https://tasks.example/ ")).toBe("https://tasks.example/graphql");
    expect(linearApiUrl("https://tasks.example:8443/t/api")).toBe(
      "https://tasks.example:8443/t/api",
    );
    expect(linearApiUrl("https://linear.app")).toBe("https://api.linear.app/graphql");
  });

  it("only accepts plaintext endpoints and issue links on loopback hosts", () => {
    for (const host of ["localhost:3100", "127.0.0.1", "[::1]:8080"]) {
      const issue = new URL(`http://${host}/acme/issue/ENG-1`);
      expect(linearApiUrl(issue.origin)).toBe(`${issue.origin}/graphql`);
      expect(isLinearShapedIssueUrl(issue)).toBe(true);
      expect(parseLinearIssueUrl(issue, host)).toMatchObject({ key: "ENG-1" });
      expect(parseLinearIssueUrl(issue)).toBeNull();
    }
    const remote = new URL("http://127.0.0.1.example/acme/issue/ENG-1");
    expect(linearApiUrl(remote.origin)).toBeNull();
    expect(isLinearShapedIssueUrl(remote)).toBe(false);
    expect(parseLinearIssueUrl(remote, remote.host)).toBeNull();
  });

  it("refuses malformed endpoints, credentials, queries and fragments", () => {
    for (const value of [
      "tasks.example",
      "https:///tasks.example",
      "https://bad host",
      "https://name:pass@tasks.example",
      "https://tasks.example/graphql?secret=1",
      "https://tasks.example/#fragment",
      "ftp://tasks.example",
    ]) {
      expect(linearApiUrl(value), value).toBeNull();
    }
  });
});
