import { type GmackoReleaseInput } from "@t3tools/contracts/gmackoRelease";

import type { RelaySite } from "./relaySites.ts";

type Tool = GmackoReleaseInput["tool"];

/** Who checks a signature: Gatekeeper for the Portal's call, or for Runway's own. */
export type RelayForm = "portal" | "runway";

/**
 * The exact bytes Gatekeeper rebuilds for one relay call, from T3's own pinned tools. Key order is
 * part of the contract, and arguments follow the pinned order whatever order the caller used.
 * Without a tool it is the permission to list them. A tool the
 * installation lacks, or a plan for another stage, has no bytes.
 */
export function relayRequestText(input: {
  readonly site: RelaySite;
  readonly form: RelayForm;
  readonly person: string;
  readonly revision: string;
  readonly call?: { readonly tool: Tool; readonly arguments: Readonly<Record<string, unknown>> };
}): string | undefined {
  const { call, form, person, revision, site } = input;
  const subject = { type: "identity", id: person };
  const resource = { type: "gatekeeper-resource", id: site.target };
  if (call === undefined) {
    const body = { subject, resource, context: { gatewayRevision: revision } };
    return `/relay/v1/tools/list\n${JSON.stringify(body)}`;
  }
  const tool = site.tools[call.tool];
  if (tool === undefined) return undefined;
  if ("stage" in tool.properties && call.arguments.stage !== site.stage) return undefined;
  const { effect, properties } = tool;
  const body = {
    subject,
    action: { name: `runway.${call.tool.replaceAll("_", ".")}` },
    resource,
    context: {
      gatewayRevision: revision,
      tool: form === "portal" ? `runway__${call.tool}` : call.tool,
      effect,
      arguments: Object.fromEntries(
        Object.keys(properties).map((name) => [name, call.arguments[name]]),
      ),
    },
  };
  return `/access/v1/evaluation\n${JSON.stringify(body)}`;
}

/** What `relay_call_status` finds a call by, before hashing: its key and its Runway signature's ID. */
export const relayCallIdText = (kid: string, jti: string) => JSON.stringify([kid, jti]);
