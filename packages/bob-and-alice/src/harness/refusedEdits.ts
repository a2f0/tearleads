import type { Device } from "./device";

/** What a device keeps of the edits to one note that its user may not make. */
export interface KeptEdits {
  /** Each whole text the device tried to give the note. */
  readonly texts: ReadonlySet<string>;
  /** The lines those edits added to what the device showed before. */
  readonly lines: ReadonlySet<string>;
}

const NONE: KeptEdits = { lines: new Set(), texts: new Set() };

/** The refused edits that each device keeps, by note. */
export class RefusedEdits {
  private readonly byDevice = new Map<Device, Map<string, KeptEdits>>();

  /** `device` showed `before` and took `text` in its place. */
  add(device: Device, documentId: string, before: string, text: string): void {
    const documents = this.byDevice.get(device) ?? new Map<string, KeptEdits>();
    const kept = documents.get(documentId) ?? NONE;
    const shown = new Set(before.split("\n"));
    const added = text.split("\n").filter((line) => !shown.has(line));
    documents.set(documentId, {
      lines: new Set([...kept.lines, ...added]),
      texts: new Set([...kept.texts, text]),
    });
    this.byDevice.set(device, documents);
  }

  on(device: Device, documentId: string): KeptEdits {
    return this.byDevice.get(device)?.get(documentId) ?? NONE;
  }

  /** For edits that are not refused any more: they are part of the note now. */
  forget(device: Device, documentId: string): void {
    this.byDevice.get(device)?.delete(documentId);
  }

  /** `next` is the same install as `device`, started again. */
  handOver(device: Device, next: Device): void {
    const documents = this.byDevice.get(device);
    if (!documents) return;
    this.byDevice.set(next, documents);
    this.byDevice.delete(device);
  }
}

/**
 * Whether `text` is `known` with nothing but some of `lines` added, each once. A
 * device keeps a refused edit until its writer may write again, and the edit
 * keeps no newer text away meanwhile, so the device shows both. Taking `lines`
 * away must leave exactly `known`, in its order: a line that is missing, moved,
 * damaged, deleted before, sent twice, or written by anybody else makes this
 * false.
 */
export function addsOnly(
  lines: ReadonlySet<string>,
  text: string,
  known: string,
): boolean {
  const added = new Set(lines);
  for (const line of known.split("\n")) added.delete(line);
  const rest = text.split("\n").filter((line) => !added.delete(line));
  return rest.join("\n") === known;
}
