import { expect, it } from "vite-plus/test";

import { isGmackoHostedServer, isGmackoMachineServer } from "./gmackoPortal.ts";

it("requires a local credential on the exact selected HTTPS server", () => {
  const pin = { name: "reports", url: "https://data.test/mcp" };
  const header = { name: "Authorization", value: "Bearer ${TOKEN}", sensitive: false };
  const transport = { type: "http" as const, url: pin.url, headers: [header] };
  const server = { enabled: true, transport };
  expect(isGmackoHostedServer(pin, server)).toBe(true);
  expect(isGmackoHostedServer(pin, server, "https://data.test")).toBe(false);
  expect(
    isGmackoHostedServer(pin, {
      ...server,
      transport: { ...transport, headers: [{ ...header, sensitive: true, value: "test" }] },
    }),
  ).toBe(true);
  expect(isGmackoMachineServer(pin.name, server)).toBe(false);
  expect(isGmackoHostedServer(pin, { ...server, enabled: false })).toBe(false);
  expect(isGmackoHostedServer(pin, { ...server, plugin: { id: "id", displayName: "App" } })).toBe(
    false,
  );
  expect(isGmackoHostedServer(pin, { enabled: true })).toBe(false);
  for (const changed of [
    { ...transport, url: pin.url + "/other" },
    { ...transport, headers: [] },
    { ...transport, headers: [{ ...header, value: "public" }] },
    { ...transport, headers: [{ ...header, sensitive: true, value: "" }] },
    { ...transport, auth: { type: "oauth" as const, scopes: [] } },
    { ...transport, oauth: { clientId: "client" } },
  ]) {
    expect(isGmackoHostedServer(pin, { enabled: true, transport: changed })).toBe(false);
  }
  for (const name of ["gmacko", "t3-code", "t3-code-direct", "t3code-gmacko"]) {
    expect(isGmackoHostedServer({ ...pin, name }, server)).toBe(false);
  }
});

it("limits machine tools to enabled local transports owned by the environment", () => {
  const local = {
    enabled: true,
    transport: { type: "stdio", command: "inventory", args: [], env: [] },
  } as const;
  expect(isGmackoMachineServer("inventory", local)).toBe(true);
  expect(isGmackoMachineServer("gone", undefined)).toBe(false);
  expect(isGmackoMachineServer("off", { ...local, enabled: false })).toBe(false);
  expect(
    isGmackoMachineServer("plugin", { ...local, plugin: { id: "id", displayName: "App" } }),
  ).toBe(false);
  for (const name of ["gmacko", "t3-code", "t3-code-direct", "t3code-gmacko"]) {
    expect(isGmackoMachineServer(name, local)).toBe(false);
  }
  const http = (url: string) =>
    isGmackoMachineServer("loop", {
      enabled: true,
      transport: { type: "http", url, headers: [] },
    });
  for (const url of ["http://127.0.0.1:8080/mcp", "http://localhost/mcp", "https://[::1]/"]) {
    expect(http(url)).toBe(true);
  }
  for (const url of [
    "https://remote.test/mcp",
    "https://localhost.example/mcp",
    "http://127.0.0.1@remote.test/",
    "http://user@localhost/",
    "http://${HOST}/mcp",
    "file:///mcp",
    "http://0.0.0.0/mcp",
    "bad",
  ]) {
    expect(http(url)).toBe(false);
  }
});
