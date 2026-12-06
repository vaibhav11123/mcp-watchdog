/**
 * Simple Watchdog-side catalog policies for equal-budget comparison on the same race.
 * These are not product merges — keep/kill evidence for Solution 1 candidates.
 */

/** Notify-only: if notify seen and a refresh happened, use refreshed; else keep last list. */
export function notifyOnlyView(args: {
  lastList: string[];
  notifyReceived: boolean;
  refreshedList: string[];
}): string[] {
  if (args.notifyReceived && args.refreshedList.length) return [...args.refreshedList].sort();
  return [...args.lastList].sort();
}

/** Poll-only: always take current server list (anti-entropy). */
export function pollOnlyReconcile(args: { previous: string[]; current: string[] }): string[] {
  void args.previous;
  return [...args.current].sort();
}

/** Hybrid: on notify, accept poll/current; else keep previous until poll. */
export function hybridReconcile(args: {
  previous: string[];
  notifyReceived: boolean;
  polled: string[];
}): string[] {
  if (args.notifyReceived) return [...args.polled].sort();
  return [...args.previous].sort();
}
