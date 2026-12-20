/**
 * Merges what two sides made of one text. A character stays when both sides
 * kept it, and everything that either side added stays. No text is lost, so two
 * changes to one word can leave both versions next to each other.
 */

/** Beyond this many changed characters the differing middle counts as replaced. */
const MAX_CHANGED_CHARACTERS = 1_000;

interface TextChange {
  /** Text added before the base character with this index. */
  readonly added: ReadonlyMap<number, string>;
  readonly removed: ReadonlySet<number>;
  /** Characters added and removed. */
  readonly size: number;
}

/**
 * Myers' shortest edit: the pairs of equal characters on the path from `base`
 * to `next`, or null when more than the limit changed.
 */
function keptPairs(
  base: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): ReadonlyArray<readonly [number, number]> | null {
  const limit = Math.min(base.length + next.length, MAX_CHANGED_CHARACTERS);
  const offset = limit + 1;
  const reach = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  const at = (row: Int32Array, diagonal: number) => row[offset + diagonal] ?? 0;
  const goesDown = (row: Int32Array, diagonal: number, depth: number) =>
    diagonal === -depth ||
    (diagonal !== depth && at(row, diagonal - 1) < at(row, diagonal + 1));
  for (let depth = 0; depth <= limit; depth += 1) {
    trace.push(reach.slice());
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      let x = goesDown(reach, diagonal, depth)
        ? at(reach, diagonal + 1)
        : at(reach, diagonal - 1) + 1;
      while (x < base.length && base[x] === next[x - diagonal]) x += 1;
      reach[offset + diagonal] = x;
      if (x < base.length || x - diagonal < next.length) continue;
      return walkBack(trace, base.length, next.length, at, goesDown);
    }
  }
  return null;
}

function walkBack(
  trace: ReadonlyArray<Int32Array>,
  baseLength: number,
  nextLength: number,
  at: (row: Int32Array, diagonal: number) => number,
  goesDown: (row: Int32Array, diagonal: number, depth: number) => boolean,
): ReadonlyArray<readonly [number, number]> {
  const pairs: Array<readonly [number, number]> = [];
  let x = baseLength;
  let y = nextLength;
  for (let depth = trace.length - 1; depth >= 0; depth -= 1) {
    const row = trace[depth];
    if (!row) break;
    const diagonal = x - y;
    const down = goesDown(row, diagonal, depth);
    const fromDiagonal = down ? diagonal + 1 : diagonal - 1;
    const fromX = depth === 0 ? 0 : at(row, fromDiagonal);
    const fromY = depth === 0 ? 0 : fromX - fromDiagonal;
    while (x > fromX && y > fromY) {
      x -= 1;
      y -= 1;
      pairs.push([x, y]);
    }
    x = fromX;
    y = fromY;
  }
  return pairs.reverse();
}

function changeBetween(
  base: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): TextChange {
  let start = 0;
  while (start < base.length && base[start] === next[start]) start += 1;
  let baseEnd = base.length;
  let nextEnd = next.length;
  while (
    baseEnd > start &&
    nextEnd > start &&
    base[baseEnd - 1] === next[nextEnd - 1]
  ) {
    baseEnd -= 1;
    nextEnd -= 1;
  }
  const kept =
    baseEnd === start || nextEnd === start
      ? []
      : (keptPairs(base.slice(start, baseEnd), next.slice(start, nextEnd)) ??
        []);
  const added = new Map<number, string>();
  const removed = new Set<number>();
  let size = 0;
  let baseAt = start;
  let nextAt = start;
  for (const [x, y] of [...kept, [baseEnd - start, nextEnd - start] as const]) {
    const text = next.slice(nextAt, start + y).join("");
    if (text.length > 0) added.set(baseAt, text);
    size += start + y - nextAt + (start + x - baseAt);
    for (let index = baseAt; index < start + x; index += 1) removed.add(index);
    baseAt = start + x + 1;
    nextAt = start + y + 1;
  }
  return { added, removed, size };
}

/** How many characters were added and removed between two texts. */
export function textDistance(left: string, right: string): number {
  return left === right
    ? 0
    : changeBetween(Array.from(left), Array.from(right)).size;
}

/** Both additions at one place, or one of them when it contains the other. */
function bothAdded(theirs: string, mine: string): string {
  if (mine.startsWith(theirs)) return mine;
  return theirs.startsWith(mine) ? theirs : theirs + mine;
}

export function mergeText(base: string, mine: string, theirs: string): string {
  if (theirs === base || theirs === mine) return mine;
  if (mine === base) return theirs;
  const units = Array.from(base);
  const own = changeBetween(units, Array.from(mine));
  const other = changeBetween(units, Array.from(theirs));
  const merged: string[] = [];
  for (let index = 0; index <= units.length; index += 1) {
    merged.push(
      bothAdded(other.added.get(index) ?? "", own.added.get(index) ?? ""),
    );
    const unit = units[index];
    if (
      unit !== undefined &&
      !own.removed.has(index) &&
      !other.removed.has(index)
    ) {
      merged.push(unit);
    }
  }
  return merged.join("");
}
