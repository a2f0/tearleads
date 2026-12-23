import { afterEach, expect, mock, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import {
  mockAttributionRuntime,
  rowsWrittenBy,
} from "../../../test/helpers/attributionReads";
import { inEveryOrder } from "../../../test/helpers/everyOrder";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import { DocumentContext } from "./DocumentsProvider";
import { serverCopyOf } from "./serverCopy";
import {
  type RowWriterResolver,
  useDocumentAttributionSegments,
  useRowWritersForDocument,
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

/** What the server has, and what has reached the page so far. */
interface World {
  readonly server: ReadonlyArray<Entry>;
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
const arrivalOf = (entry: Entry, after: ReadonlyArray<string> = []): Steps => ({
  received: { after, next: ({ server }) => ({ server: [...server, entry] }) },
  merged: {
    after: ["received", ...after],
    next: ({ shown }) => ({ shown: [...shown, entry] }),
  },
});
/** The sync that does `work`, as the page is told of it, if it is. */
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

/** What the page may show for the rows of `peer` now, besides nothing. */
function truthOf(world: World, { author, peer, signed }: Entry) {
  if (world.documentId === null) {
    return author === READER ? provenWriter(READER) : UNKNOWN_WRITER;
  }
  const signers = new Set(
    world.server
      .filter((entry) => entry.peer === peer && entry.signed)
      .map((entry) => entry.author),
  );
  if (signed && signers.size < 2) {
    return signers.size === 1 ? provenWriter(author) : UNKNOWN_WRITER;
  }
  const settled = !world.pending && !world.syncing;
  const arrived = world.shown.every((entry) => world.server.includes(entry));
  return settled && arrived ? UNPROVEN_WRITER : UNKNOWN_WRITER;
}

/**
 * The page over one order of the steps. The answers come in any order, too.
 * Returns everything that the page said and may not say.
 */
async function runInOneOrder(
  start: World,
  steps: Steps,
  choose: (count: number) => number,
) {
  let world = start;
  const history: string[] = [];
  // Counts what the document has said, and what the server had as a sync ended.
  let news = 0;
  let synced: World["server"] = [];
  const open = new Set(Object.keys(steps));
  const signaturesOf = (server: World["server"]) =>
    server
      .filter(({ signed }) => signed)
      .map(({ author, peer, start = 0 }) => ({
        authorityKind: "direct" as const,
        endCounter: start + 5,
        peerId: peer,
        startCounter: start,
        writerKeyFingerprint: `fp-${author}`,
        writerUserId: author,
      }));
  const answers = new Map<string, PromiseWithResolvers<void>>();
  const inFlight = new Map<string, Promise<object>>();
  const { runtime } = mockAttributionRuntime({
    // Like the SDK: a read joins one that has no answer yet, unless the document
    // has said something new. The server reads as soon as it is asked.
    loadDocumentEditAttribution(documentId: string) {
      const name = `${documentId} ${news}`;
      const shared = inFlight.get(name);
      if (shared) return shared;
      const segments = signaturesOf(world.server);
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
    for (const entry of world.shown) {
      const shown = resolve(entry.peer, READER);
      if (shown.status === "unknown") continue;
      // A name that was proven may stay until everything has reached the page.
      const isEarlier = open.size > 0 && entry.peer === OLD.peer;
      if (isEarlier && Bun.deepEquals(shown, provenWriter(OLD.author)))
        continue;
      if (!Bun.deepEquals(shown, truthOf(world, entry))) {
        wrong.push(`${history.join(", ")}: ${entry.peer} is ${shown.status}`);
      }
    }
  };
  const props = () => ({
    currentAuthorId: READER,
    enabled: world.open,
    rows: rowsWrittenBy(...new Set(world.shown.map(({ peer }) => peer))),
    serverCopy: serverCopyOf({
      documentId: world.documentId,
      hasPendingLocalWrites: world.pending,
      ready: true,
      syncing: world.syncing,
    }),
  });
  const store = {
    getSnapshot: () => world,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
  // The rows, and the history of the same document beside them.
  const mount = () =>
    renderHook(
      (input) => {
        const resolve = useRowWritersForDocument(input);
        const segments = useDocumentAttributionSegments(input.enabled);
        // Every commit counts, not only the last one of a step.
        useLayoutEffect(() => check(resolve));
        return { resolve, segments };
      },
      {
        initialProps: props(),
        wrapper: ({ children }) => (
          <DocumentContext.Provider value={store}>
            {children}
          </DocumentContext.Provider>
        ),
      },
    );
  let page: ReturnType<typeof mount> | null = null;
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
    history.push(step ?? `answer to ${answered}`);
    if (step !== undefined) {
      open.delete(step);
      const change = steps[step]?.next(world) ?? {};
      world = { ...world, ...change };
      if ("shown" in change || "pending" in change || "syncing" in change) {
        news += 1;
      }
      if (step === "syncEnded") synced = world.server;
      runtime.auth.isAuthenticated = world.signedIn;
      if (step === "mount") page = mount();
      else page?.rerender(props());
    } else if (answered !== undefined) {
      await answer(answered);
    }
  }
  while (answers.size > 0) await answer([...answers.keys()][0] ?? "");
  for (const entry of world.shown) {
    const shown = page?.result.current.resolve(entry.peer, READER);
    if (!Bun.deepEquals(shown, truthOf(world, entry))) {
      wrong.push(`${history.join(", ")}: ${entry.peer} ends ${shown?.status}`);
    }
  }
  const inHistory = page?.result.current.segments ?? [];
  for (const signature of signaturesOf(synced)) {
    if (!inHistory.some((held) => Bun.deepEquals(held, signature))) {
      wrong.push(
        `${history.join(", ")}: the history lacks ${signature.peerId}`,
      );
    }
  }
  cleanup();
  mock.restore();
  return wrong;
}

test.each([
  ["an own edit", SENT, { ...OWN_EDIT, ...syncOf("uploaded") }],
  ["an own edit, whose sync the page does not see", SENT, OWN_EDIT],
  [
    "a row of somebody else",
    SENT,
    { ...arrivalOf(FOREIGN), ...syncOf("received") },
  ],
  ["such a row, whose sync the page does not see", SENT, arrivalOf(FOREIGN)],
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
    { ...UPLOAD, ...arrivalOf(FOREIGN), ...syncOf("uploaded") },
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
