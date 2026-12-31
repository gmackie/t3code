import { assert, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { gatewayCandidate, gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpGatewayEnabled: true,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  const loopback = {
    ...settingsWith("http://127.0.0.1:5000/mcp", "Bearer local"),
    gmackoPortalMachineServers: ["notes"],
  };
  const previous = gatewayCandidate(loopback, thread, "notes");
  assert.isDefined(previous);
  const gatewayOff = { ...loopback, mcpGatewayEnabled: false };
  assert.isFalse(gatewayStillAllows(gatewayOff, thread, previous!));
  assert.isUndefined(gatewayCandidate(gatewayOff, thread, "notes"));
  const restricted = { ...loopback, gmackoPortalOnly: true };
  assert.isFalse(gatewayStillAllows(restricted, thread, previous!));
  assert.isUndefined(gatewayCandidate(restricted, thread, "notes"));
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});
