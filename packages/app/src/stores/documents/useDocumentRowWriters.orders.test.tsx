import { afterEach, expect, mock, test } from "bun:test";
import type { DocumentSnapshot, DocumentStore } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import {
  mockAttributionRuntime,
  rowsWrittenBy,
  versionOf,
} from "../../../test/helpers/attributionReads";
import { inEveryOrder } from "../../../test/helpers/everyOrder";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import { DocumentContext } from "./DocumentsProvider";
import {
  type RowWriterResolver,
  useDocumentAttributionSegments,
  useDocumentRowWriters,
} from "./useDocumentRowWriters";

const READER = "reader-1";

afterEach(() => {
  cleanup();
  mock.restore();
});

/** An edit, by who really wrote it. All rows name the reader as their writer. */
interface Entry {
  readonly author: string;
  readonly peer: string;
  readonly signed: boolean;
  /** How many operations of its peer come before it. */
  readonly start?: number;
}
const OLD: Entry = { author: "writer-1", peer: "7", signed: true };
const OWN: Entry = { author: READER, peer: "9", signed: true };
const FOREIGN: Entry = { author: "writer-2", peer: "8", signed: true };
const UNSIGNED: Entry = { author: "writer-3", peer: "6", signed: false };
const LATER: Entry = { ...OLD, start: 5 };
const SECOND_SIGNER: Entry = { ...FOREIGN, peer: OLD.peer, start: 5 };

/** What the server has, and what this device has so far. */
interface World {
  readonly server: ReadonlyArray<Entry>;
  /** What this device pulled and could not use. It never shows it. */
  readonly voided: ReadonlyArray<Entry>;
  readonly shown: ReadonlyArray<Entry>;
  readonly documentId: string | null;
  readonly pending: boolean;
  readonly syncing: boolean;
  readonly signedIn: boolean;
  /** Whether the reader is at the rows. */
  readonly open: boolean;
}
const SENT: World = {
  documentId: "doc-1",
  open: true,
  pending: false,
  server: [OLD],
  shown: [OLD],
  signedIn: true,
  syncing: false,
  voided: [],
};
const EDITED: World = { ...SENT, pending: true, shown: [OLD, OWN] };
const UNSENT: World = {
  ...SENT,
  documentId: null,
  pending: true,
  server: [],
  shown: [OWN],
};

/** Something that happens, once everything in `after` has. */
interface Step {
  readonly after?: ReadonlyArray<string>;
  readonly next: (world: World) => Partial<World>;
}
type Steps = Readonly<Record<string, Step>>;

const MOUNT: Steps = { mount: { next: () => ({}) } };
const UPLOAD: Steps = {
  uploaded: { next: ({ server }) => ({ server: [...server, OWN] }) },
  settled: { after: ["uploaded"], next: () => ({ pending: false }) },
};
const OWN_EDIT: Steps = {
  ...UPLOAD,
  edited: { next: ({ shown }) => ({ pending: true, shown: [...shown, OWN] }) },
  uploaded: {
    after: ["edited"],
    next: ({ server }) => ({ server: [...server, OWN] }),
  },
};
/** An edit in a session whose earlier edits the server has already. */
const OWN_AGAIN: Entry = { ...OWN, start: 5 };
const SENT_OWN: World = { ...SENT, server: [OLD, OWN], shown: [OLD, OWN] };
/** The same, but nobody signed the earlier ones. */
const UNSIGNED_OWN: World = {
  ...SENT,
  server: [OLD, { ...OWN, signed: false }],
  shown: [OLD, { ...OWN, signed: false }],
};
const LATER_OWN_EDIT: Steps = {
  ...UPLOAD,
  edited: {
    next: ({ shown }) => ({ pending: true, shown: [...shown, OWN_AGAIN] }),
  },
  uploaded: {
    after: ["edited"],
    next: ({ server }) => ({ server: [...server, OWN_AGAIN] }),
  },
};
const arrivalOf = (entry: Entry, after: ReadonlyArray<string> = []): Steps => ({
  received: { after, next: ({ server }) => ({ server: [...server, entry] }) },
  merged: {
    after: ["received", ...after],
    next: ({ shown }) => ({ shown: [...shown, entry] }),
  },
});
const voidOf = (entry: Entry): Steps => ({
  received: { next: ({ server }) => ({ server: [...server, entry] }) },
  voided: {
    after: ["received"],
    next: ({ voided }) => ({ voided: [...voided, entry] }),
  },
});
/** The sync that does `work`, as the document tells of it. */
const syncOf = (work: string): Steps => ({
  syncStarted: { next: () => ({ syncing: true }) },
  syncEnded: {
    after: ["syncStarted", work],
    next: () => ({ syncing: false }),
  },
});
const FIRST_UPLOAD: Steps = {
  uploaded: { next: () => ({ server: [OWN] }) },
  // The id and the pending state reach the page in one answer of the engine.
  settled: {
    after: ["uploaded"],
    next: () => ({ documentId: "doc-1", pending: false }),
  },
};
const SIGNED_OUT: Steps = {
  signedOut: { next: () => ({ signedIn: false }) },
  signedIn: { after: ["signedOut"], next: () => ({ signedIn: true }) },
};
const AWAY: Steps = {
  left: { next: () => ({ open: false }) },
  cameBack: { after: ["left"], next: () => ({ open: true }) },
};

const signaturesOf = (entries: ReadonlyArray<Entry>) =>
  entries
    .filter(({ signed }) => signed)
    .map(({ author, peer, start = 0 }) => ({
      authorityKind: "direct" as const,
      endCounter: start + 5,
      peerId: peer,
      startCounter: start,
      writerKeyFingerprint: `fp-${author}`,
      writerUserId: author,
    }));

/** The version of a device that has `entries`. Its text differs each time. */
let isTurned = false;
function versionAt(entries: ReadonlyArray<Entry>): string {
  const counters = new Map<string, number>();
  for (const { peer, start = 0 } of entries) {
    counters.set(peer, Math.max(counters.get(peer) ?? 0, start + 5));
  }
  isTurned = !isTurned;
  return versionOf(...(isTurned ? [...counters].reverse() : counters));
}

/** What the page may show for the rows of `peer`, besides nothing. */
function truthOf(seen: World, { author, peer }: Entry) {
  if (seen.documentId === null) {
    return author === READER ? provenWriter(READER) : UNKNOWN_WRITER;
  }
  const settled = !seen.pending && !seen.syncing;
  const signers = new Set(
    signaturesOf(seen.shown.filter((entry) => seen.server.includes(entry)))
      .filter(({ peerId }) => peerId === peer)
      .map(({ writerUserId }) => writerUserId),
  );
  if (signers.size === 1 && signers.has(author)) return provenWriter(author);
  return settled ? UNPROVEN_WRITER : UNKNOWN_WRITER;
}

/**
 * The page over one order of the steps. The answers come in any order, too, and
 * the page may miss the state after any step: React shows only the last one.
 * Returns everything that the page said and may not say.
 */
async function runInOneOrder(
  start: World,
  steps: Steps,
  choose: (count: number) => number,
) {
  let world = start;
  // What the page was told last, with what the server had by then.
  let seen = start;
  const history: string[] = [];
  // Counts what the document has said.
  let news = 0;
  const open = new Set(Object.keys(steps));
  const answers = new Map<string, PromiseWithResolvers<void>>();
  const inFlight = new Map<string, Promise<object>>();
  const { runtime } = mockAttributionRuntime({
    // Like the SDK: a read joins one that has no answer yet, unless the document
    // has said something new, and leaves out what this device voided. The server
    // reads as soon as it is asked.
    loadDocumentEditAttribution(documentId: string) {
      const name = `${documentId} ${news}`;
      const shared = inFlight.get(name);
      if (shared) return shared;
      const { server, voided } = world;
      const segments = signaturesOf(
        server.filter((entry) => !voided.includes(entry)),
      );
      const answer = Promise.withResolvers<void>();
      answers.set(name, answer);
      const read = answer.promise.then(() => {
        inFlight.delete(name);
        return { attributionRevision: 1, documentId, segments };
      });
      inFlight.set(name, read);
      return read;
    },
  });
  const wrong: string[] = [];
  const check = (resolve: RowWriterResolver) => {
    for (const entry of seen.shown) {
      const shown = resolve(entry.peer, READER);
      if (shown.status === "unknown") continue;
      // A name that was proven may stay while changes are on their way.
      const isEarlier =
        (seen.pending || seen.syncing) && entry.peer === OLD.peer;
      if (isEarlier && Bun.deepEquals(shown, provenWriter(OLD.author)))
        continue;
      if (!Bun.deepEquals(shown, truthOf(seen, entry))) {
        wrong.push(`${history.join(", ")}: ${entry.peer} is ${shown.status}`);
      }
    }
  };
  const snapshot = (): Partial<DocumentSnapshot> => ({
    currentAuthorId: READER,
    documentId: seen.documentId,
    hasPendingLocalWrites: seen.pending,
    ready: true,
    rows: rowsWrittenBy(...new Set(seen.shown.map(({ peer }) => peer))),
    syncing: seen.syncing,
    versionVector: versionAt(seen.shown),
  });
  let told = snapshot();
  const store = {
    getSnapshot: () => told,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
  // The rows, and the history of the same document beside them.
  const mount = () =>
    renderHook(
      () => {
        const resolve = useDocumentRowWriters(seen.open);
        const segments = useDocumentAttributionSegments(seen.open);
        // Every commit counts, not only the last one of a step.
        useLayoutEffect(() => check(resolve));
        return { resolve, segments };
      },
      {
        wrapper: ({ children }) => (
          <DocumentContext.Provider value={store}>
            {children}
          </DocumentContext.Provider>
        ),
      },
    );
  let page: ReturnType<typeof mount> | null = null;
  const tell = () => {
    seen = world;
    told = snapshot();
    runtime.auth.isAuthenticated = world.signedIn;
    page?.rerender();
  };
  const answer = async (name: string) => {
    const pending = answers.get(name);
    answers.delete(name);
    await act(async () => pending?.resolve());
  };
  while (open.size > 0) {
    const ready = [...open].filter(
      (name) => !steps[name]?.after?.some((earlier) => open.has(earlier)),
    );
    const chosen = choose(ready.length + answers.size);
    const step = ready[chosen];
    const answered = [...answers.keys()][chosen - ready.length];
    if (step !== undefined) {
      open.delete(step);
      const change = steps[step]?.next(world) ?? {};
      world = { ...world, ...change };
      const isNews =
        "shown" in change || "pending" in change || "syncing" in change;
      if (isNews) news += 1;
      // Only the document and the session tell the page anything.
      const tells = isNews || "signedIn" in change || "open" in change;
      const isSeen = page !== null && tells && choose(2) === 0;
      history.push(isSeen || !tells ? step : `${step} unseen`);
      if (step === "mount") {
        tell();
        page = mount();
      } else if (isSeen) tell();
    } else if (answered !== undefined) {
      history.push(`answer to ${answered}`);
      await answer(answered);
    }
  }
  tell();
  while (answers.size > 0) await answer([...answers.keys()][0] ?? "");
  for (const entry of world.shown) {
    const shown = page?.result.current.resolve(entry.peer, READER);
    if (!Bun.deepEquals(shown, truthOf(world, entry))) {
      wrong.push(`${history.join(", ")}: ${entry.peer} ends ${shown?.status}`);
    }
  }
  const inHistory = page?.result.current.segments;
  const all = world.server.filter((entry) => world.shown.includes(entry));
  if (!Bun.deepEquals(inHistory, signaturesOf(all))) {
    wrong.push(`${history.join(", ")}: the history has other signatures`);
  }
  cleanup();
  mock.restore();
  return wrong;
}

test.each([
  ["an own edit", SENT, OWN_EDIT],
  ["a synced own edit", SENT, { ...OWN_EDIT, ...syncOf("uploaded") }],
  ["a later own edit", SENT_OWN, LATER_OWN_EDIT],
  ["an own edit after one that nobody signed", UNSIGNED_OWN, LATER_OWN_EDIT],
  [
    "a row of somebody else",
    SENT,
    { ...arrivalOf(FOREIGN), ...syncOf("received") },
  ],
  [
    "a row that nobody signed",
    SENT,
    { ...arrivalOf(UNSIGNED), ...syncOf("received") },
  ],
  [
    "a row that comes while an own edit waits",
    SENT,
    { ...OWN_EDIT, ...arrivalOf(UNSIGNED) },
  ],
  ["the first upload", UNSENT, { ...FIRST_UPLOAD, ...syncOf("uploaded") }],
  [
    "a row that names the reader right after the first upload",
    UNSENT,
    { ...FIRST_UPLOAD, ...arrivalOf(FOREIGN, ["settled"]) },
  ],
  [
    "a row of somebody else while an own edit is sent",
    EDITED,
    { ...UPLOAD, ...arrivalOf(FOREIGN) },
  ],
  [
    "a later edit of the same writer",
    SENT,
    { ...arrivalOf(LATER), ...syncOf("received") },
  ],
  [
    "a second signer of the same peer",
    SENT,
    { ...arrivalOf(SECOND_SIGNER), ...syncOf("received") },
  ],
  [
    "an update of a second signer that is void",
    SENT,
    { ...voidOf(SECOND_SIGNER), ...syncOf("voided") },
  ],
  [
    "another sign-in while a row comes",
    SENT,
    { ...SIGNED_OUT, ...arrivalOf(UNSIGNED) },
  ],
  ["a reader who comes back to an own edit", SENT, { ...AWAY, ...OWN_EDIT }],
] as const)(
  "%s: no name without proof, and no doubt while something is open",
  async (_name, start, steps) => {
    const wrong: string[] = [];
    await inEveryOrder(async (choose) => {
      wrong.push(
        ...(await runInOneOrder(start, { ...MOUNT, ...steps }, choose)),
      );
    });
    expect(wrong.slice(0, 5)).toEqual([]);
  },
);
