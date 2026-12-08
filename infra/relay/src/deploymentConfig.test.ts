import { describe, expect, it } from "vite-plus/test";

import { isManagedEndpointHostname, relayCreatesEdgeWildcardDns } from "./deploymentConfig.ts";

it("skips the zone wildcard when the operator already has that name", () => {
  expect(relayCreatesEdgeWildcardDns("prod", true)).toBe(true);
  expect(relayCreatesEdgeWildcardDns("prod", false)).toBe(false);
  expect(relayCreatesEdgeWildcardDns("dev_julius", true)).toBe(false);
});

describe("managed endpoint names", () => {
  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});
