/**
 * Runs `run` once for every way in which its choices can go. `choose(count)`
 * returns a number below `count`, and the same choices lead to the same run.
 * Returns the number of runs.
 */
export async function inEveryOrder(
  run: (choose: (count: number) => number) => Promise<void>,
): Promise<number> {
  const taken: number[] = [];
  let runs = 0;
  do {
    const counts: number[] = [];
    await run((count) => {
      const at = counts.push(count) - 1;
      taken[at] ??= 0;
      return taken[at];
    });
    runs += 1;
    // The last choice that has another way goes that way next.
    let last = counts.length - 1;
    while (last >= 0 && (taken[last] ?? 0) + 1 >= (counts[last] ?? 0)) {
      last -= 1;
    }
    taken.length = last + 1;
    if (last >= 0) taken[last] = (taken[last] ?? 0) + 1;
  } while (taken.length > 0);
  return runs;
}
