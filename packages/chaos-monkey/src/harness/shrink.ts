/**
 * Leaves out as many of `items` as it can while `fails` still says yes: halves
 * first, then ever smaller pieces, then single items until none can go.
 */
export async function shrink<Item>(
  items: readonly Item[],
  fails: (candidate: readonly Item[]) => Promise<boolean>,
): Promise<readonly Item[]> {
  let kept = items;
  let size = Math.ceil(items.length / 2);
  while (size > 0) {
    let removed = false;
    let start = 0;
    while (start < kept.length) {
      const candidate = kept.filter(
        (_, index) => index < start || index >= start + size,
      );
      if (await fails(candidate)) {
        kept = candidate;
        removed = true;
      } else {
        start += size;
      }
    }
    if (size > 1) size = Math.min(Math.floor(size / 2), kept.length);
    else if (!removed) size = 0;
  }
  return kept;
}

/**
 * The first line of `message` that says anything, without what it adds in
 * brackets: the requests and errors on the way there, which differ every time. All
 * failed assertions begin alike, so theirs also names the fields that differed.
 */
export function headline(message: string): string {
  // A terminal gets its assertion messages in color.
  const plain = Bun.stripANSI(message);
  const line = plain.split("\n").find((each) => each.trim() !== "") ?? "";
  const short = line.replace(/^((?:"(?:[^"\\]|\\.)*"|[^"])*?) \(.*$/, "$1");
  if (!line.startsWith("expect(")) return short;
  const fields = [...plain.matchAll(/^[-+]\s+"(\w+)":/gm)].map(
    ([, name]) => name,
  );
  return [short, ...new Set(fields)].join(" ");
}

/**
 * What kind of failure `message` tells of, without what differs between two runs
 * of one fault: names of devices, quoted texts, ids, and numbers. A shorter run
 * that fails in another way has found something else, and must not replace the
 * failure that is being shrunk.
 */
export function failureKind(message: string): string {
  return headline(message)
    .replace(/"(?:[^"\\]|\\.)*"/g, "TEXT")
    .replace(/\b(?:alice|bob|carol)(?:-device-\d+)?\b/g, "DEVICE")
    .replace(/\b(?:note|Folder|Group|id)-\d+\b/g, "NAME")
    .replace(/\d+/g, "N");
}
