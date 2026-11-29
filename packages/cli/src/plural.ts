/** "1 folder", "2 folders"; `nouns` for an irregular plural ("entries"). */
export function plural(
  count: number,
  noun: string,
  nouns = `${noun}s`,
): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}
