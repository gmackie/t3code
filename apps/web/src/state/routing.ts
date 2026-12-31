import { msg, type Msg } from "gt-react";
/**
 * What each environment's Pistache router reports. Every connected environment answers the same
 * typed query; the page lists environments with a configured router, and the composer badge asks
 * one environment about one thread.
 */
import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type RoutingOverview, type RoutingThreadHistory } from "@t3tools/contracts/routing";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

export interface EnvironmentRoutingStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly error: string | Msg | null;
  readonly overview: RoutingOverview | null;
}

const routingOverviewsAtom = Atom.make((get): readonly EnvironmentRoutingStatus[] => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const statuses: EnvironmentRoutingStatus[] = [];
  for (const [environmentId, presentation] of presentations) {
    const result = get(serverEnvironment.routingOverview({ environmentId, input: {} }));
    statuses.push({
      environmentId,
      label: presentation.entry.target.label,
      isPending: result.waiting,
      error: result._tag === "Failure" ? msg("This environment could not report routing.") : null,
      overview: Option.getOrNull(AsyncResult.value(result)),
    });
  }
  return statuses;
}).pipe(Atom.withLabel("web-routing:overviews"));

export function useRoutingOverviews(): readonly EnvironmentRoutingStatus[] {
  return useAtomValue(routingOverviewsAtom);
}

export function useRoutingThreadHistory(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): RoutingThreadHistory | null {
  const result = useAtomValue(
    serverEnvironment.routingThreadHistory({ environmentId, input: { threadId } }),
  );
  return Option.getOrNull(AsyncResult.value(result));
}
