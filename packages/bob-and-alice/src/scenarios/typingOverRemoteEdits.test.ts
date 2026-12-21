import { afterEach, expect, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { hasUnsentEdit, readDocument } from "../harness/documentReads";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const WORDS = 12;

/** As the editor does: the whole text, made from what it shows right now. */
function type(store: DocumentStore, change: (shown: string) => string) {
  return store.setText(change(store.getSnapshot().text));
}

async function pull(store: DocumentStore) {
  const { signal } = new AbortController();
  await store.requestRemoteSyncAndWait(signal);
}

// Each time the phone finishes pulling one of the laptop's words into SQLite,
// it types from what the editor still shows before the async snapshot refresh
// lands. The phone sends the whole note on each key press, so without
// `baseVersion` / `overtaken` the unseen word would be wiped out.
test.each(["at the other end", "at the same place"])(
  "typing without a pause keeps what another device writes %s",
  async (place) => {
    world = await World.create();
    const alice = await world.register("alice");
    const start = "The note as it was.";
    const note = await world.createDocument(alice, world.root(alice), start);
    const [laptop] = alice.devices;
    const phone = await world.newDevice(alice);
    if (!laptop) throw new Error("no laptop");
    const onLaptop = await readDocument(laptop, world.documentRef(note));
    const onPhone = await readDocument(phone, world.documentRef(note));
    if (!onLaptop || !onPhone) throw new Error("the note did not open");

    const words = Array.from({ length: WORDS }, (_, n) => `<${n}>`);
    let typed = 0;
    let phase: "armed" | "idle" | "pulling" = "idle";
    const pendingTypes: Promise<void>[] = [];
    const unsubscribe = onPhone.subscribe(() => {
      const { syncing } = onPhone.getSnapshot();
      if (phase === "armed" && syncing) {
        phase = "pulling";
      } else if (phase === "pulling" && !syncing) {
        phase = "idle";
        typed += 1;
        pendingTypes.push(type(onPhone, (shown) => `${shown}!`));
      }
    });

    try {
      for (const word of words) {
        await until(
          () => !onPhone.getSnapshot().syncing,
          `phone idle before ${word}`,
        );
        phase = "armed";
        await type(onLaptop, (shown) =>
          place === "at the same place" ? shown + word : word + shown,
        );
        await until(
          async () => !(await hasUnsentEdit(laptop, note.documentId)),
          `laptop ${word} to sync`,
        );
        if (phase === "armed") onPhone.requestRemoteSync();
        await until(() => phase === "idle", `phone pull and type for ${word}`);
        await Promise.all(pendingTypes.splice(0));
        await until(
          async () => !(await hasUnsentEdit(phone, note.documentId)),
          `phone edit after ${word} to sync`,
        );
      }
    } finally {
      unsubscribe();
    }

    for (let turn = 0; turn < 2; turn += 1) {
      await pull(onPhone);
      await pull(onLaptop);
    }
    await Promise.all([phone.idle(), laptop.idle()]);
    const { text } = onPhone.getSnapshot();
    expect(typed).toBe(WORDS);
    expect(words.filter((word) => !text.includes(word))).toEqual([]);
    expect(text.split("!")).toHaveLength(typed + 1);
    expect(onLaptop.getSnapshot().text).toBe(text);
  },
  60_000,
);
