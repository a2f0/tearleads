/** What a finished browser seed run shows in System Monitor. */
export interface BrowserSeedOutcome {
  readonly details: readonly string[];
  readonly summary: string;
}

export function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}
