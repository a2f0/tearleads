/** A latency in milliseconds, with more digits below 10 µs. */
export function formatMs(value: number): string {
  return value >= 0.01 ? value.toFixed(4) : value.toFixed(6);
}

export function formatSpeedup(value: number): string {
  return `${value.toFixed(2)}x`;
}

export function tableRow(...cells: readonly (string | number)[]): string {
  return `| ${cells.join(" | ")} |`;
}
