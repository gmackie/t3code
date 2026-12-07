/**
 * Only the Files route opens its column for each new thread. The review column on a thread
 * follows the user's open or closed choice, so switching threads never reopens it.
 */
export function routeInspectorRevealKey(input: {
  readonly routeInspectorKind: "files" | "review" | undefined;
  readonly threadCwd: string | null;
  readonly threadIdentity: string | null;
}): string | undefined {
  return input.routeInspectorKind === "files" && input.threadCwd !== null
    ? (input.threadIdentity ?? undefined)
    : undefined;
}
