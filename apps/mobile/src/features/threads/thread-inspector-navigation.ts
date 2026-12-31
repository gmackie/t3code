import { StackActions, useNavigation, type NavigationState } from "@react-navigation/native";
import { createContext, use, useEffect, useEffectEvent, useRef } from "react";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { Platform } from "react-native";

import { resolveMobileSideThreadPresentation } from "@t3tools/client-runtime/side-thread";

import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";

export type ThreadInspectorMode = "route" | "git" | "files" | "agents" | "preview";

export type ThreadInspectorTarget = {
  /** "linkedThread" is a thread on a linked environment, read through `linked.viaEnvironmentId`. */
  readonly type: "thread" | "linkedThread" | "device" | "localPreview" | "review" | "browser";
  readonly environmentId: string;
  readonly threadId: string;
  /** Opened from the Agents inspector pane, so the preview header offers a Back button to Agents. */
  readonly fromAgents?: boolean;
  readonly linked?: {
    readonly viaEnvironmentId: string;
    readonly label: string;
    readonly title?: string;
  };
  readonly deviceKey?: string;
  readonly tabId?: string;
  /** Keeps a diff line selection when its full-screen review moves into the column. */
  readonly reviewKey?: string;
  readonly repositoryPath?: string;
  /** The environment's localhost page a "localPreview" shows. */
  readonly url?: string;
  readonly currentUrl?: string;
};

export const ThreadInspectorNavigationContext = createContext<
  ((target: ThreadInspectorTarget) => void) | null
>(null);

export function useOpenThreadInspector() {
  const navigation = useNavigation();
  const { fileInspector } = useWorkspacePaneState();
  const openInInspector = use(ThreadInspectorNavigationContext);
  return (
    source: { readonly environmentId: string; readonly threadId: string },
    target: ThreadInspectorTarget,
  ) => {
    const sideThread = target.type === "thread" || target.type === "linkedThread";
    const presentation = resolveMobileSideThreadPresentation({
      inspectorAvailable: fileInspector.supported && (Platform.OS === "ios" || !sideThread),
    });
    if (presentation === "full-screen") return false;
    // Reviews use the host route's worktree and checkpoint selection. A nested chat opens its own review route.
    if (openInInspector && target.type === "review") return false;
    if (openInInspector) openInInspector(target);
    else {
      if (!isNearestThreadRoute(navigation.getState(), source)) return false;
      navigation.dispatch(
        StackActions.popTo("Thread", { ...source, inspector: target }, { merge: true }),
      );
    }
    return true;
  };
}

/** Opens a real thread review, keeping the current chat in place wherever it has a column. */
export function useOpenThreadReview() {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (
    thread: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly repositoryPath?: string;
    },
    replace = false,
  ) => {
    if (openInspector(thread, { type: "review", ...thread })) return;
    if (replace) navigation.dispatch(StackActions.replace("ThreadReview", thread));
    else navigation.navigate("ThreadReview", thread);
  };
}

/** A full-screen review or preview follows its thread into a newly available column. */
export function useInspectorOnExpand(target: ThreadInspectorTarget | null) {
  const navigation = useNavigation();
  const { fileInspector } = useWorkspacePaneState();
  const openInspector = useOpenThreadInspector();
  const supported = fileInspector.supported;
  const previouslySupported = useRef(supported);
  const moveIntoColumn = useEffectEvent(() => {
    if (target && navigation.isFocused()) {
      openInspector({ environmentId: target.environmentId, threadId: target.threadId }, target);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move the focused navigation route only as the window gains a column, preserving explicit maximization
  useEffect(() => {
    const expanded = supported && !previouslySupported.current;
    previouslySupported.current = supported;
    if (expanded) moveIntoColumn();
  }, [supported]);
}

/** Return to the chat under the file stack, whether it opened the file directly or in its inspector. */
export function fileReturnToThread(
  state: NavigationState | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  if (state) {
    let index = state.index;
    while (state.routes[index]?.name === "ThreadFile") index--;
    const host = state.routes[index];
    if (host?.name === "Thread" && index < state.index) {
      const { inspector } = (host.params ?? {}) as { inspector?: ThreadInspectorTarget };
      const revealInspector = inspector?.type === "thread" && matchesThread(inspector, thread);
      if (revealInspector || matchesThread(host.params, thread)) {
        // The file screen's text-selection guard swallows POP but re-dispatches POP_TO.
        return {
          action: StackActions.popTo("Thread", undefined, { merge: true }),
          revealInspector,
        };
      }
    }
  }
  return { action: StackActions.replace("Thread", thread), revealInspector: false };
}

/** Closes the screens above `thread`, or opens it when the nearest thread route is another one. */
export function useReturnToThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.replace("Thread", thread),
    );
}

/** Goes back to `thread` when it is the nearest thread route, so it is not stacked twice. */
export function useOpenThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.push("Thread", thread),
    );
}

// `Thread` has no `getId`, so `popTo("Thread")` lands on the nearest one whatever thread it shows.
function isNearestThreadRoute(
  state:
    | { readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }> }
    | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  const params = state?.routes.findLast((route) => route.name === "Thread")?.params;
  return matchesThread(params, thread);
}

function matchesThread(
  params: object | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  return (
    params !== undefined &&
    "environmentId" in params &&
    params.environmentId === thread.environmentId &&
    "threadId" in params &&
    params.threadId === thread.threadId
  );
}
