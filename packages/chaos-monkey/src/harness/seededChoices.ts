import { canApply } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import { type ChaosState, canOpenNote } from "./chaosState";

/** Deterministic 32-bit PRNG (Mulberry32) so any seed replays identically. */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Choice {
  readonly weight: number;
  readonly choose: () => ChaosOperation | Promise<ChaosOperation>;
}

/** One moment of a seeded run: what there is, and how to pick from it. */
interface Turn {
  readonly state: ChaosState;
  readonly next: () => number;
  readonly pick: <Item>(items: readonly Item[]) => Item;
  /** A line of text that no other edit of the run writes. */
  readonly line: (actor: string, tag: string) => string;
}

const MAX_FOLDERS = 4;
const MAX_GROUPS = 2;
const MAX_DOCUMENTS = 3;

/** One of `operations` that can be done now, or no choice at all. */
function oneOf(
  { pick, state }: Turn,
  weight: number,
  operations: readonly ChaosOperation[],
): readonly Choice[] {
  const possible = operations.filter((each) => canApply(state, each));
  return possible.length > 0 ? [{ choose: () => pick(possible), weight }] : [];
}

/** Every pair of one of `ones` and one of `others`. */
function pairs<One, Other, Pair>(
  ones: Iterable<One>,
  others: Iterable<Other>,
  pair: (one: One, other: Other) => Pair,
): readonly Pair[] {
  const all = [...others];
  return [...ones].flatMap((one) => all.map((other) => pair(one, other)));
}

function noteChoices(turn: Turn): readonly Choice[] {
  const { line, pick, state } = turn;
  const folders = [...state.folders.keys()];
  const documents = [...state.documents.keys()];
  const places = pairs(documents, folders, (document, folder) => ({
    document,
    folder,
  }));
  const choices: Choice[] = [];
  if (folders.length < MAX_FOLDERS) {
    const folder = `Folder-${folders.length + 1}`;
    choices.push({
      choose: () => ({ folder, kind: "createFolder", parent: pick(folders) }),
      weight: 1,
    });
  }
  if (documents.length < MAX_DOCUMENTS) {
    choices.push({
      choose: () => ({
        document: `note-${documents.length + 1}`,
        folder: pick(folders),
        kind: "createDocument",
        line: line(state.alice.name, "create"),
      }),
      weight: 2,
    });
  }
  return [
    ...choices,
    ...oneOf(
      turn,
      2,
      places.map((place) => ({ ...place, kind: "linkDocument" })),
    ),
    ...oneOf(
      turn,
      2,
      places.map((place) => ({ ...place, kind: "unlinkDocument" })),
    ),
  ];
}

function shareChoices(turn: Turn): readonly Choice[] {
  const { peers, folders } = turn.state;
  const shares = pairs(folders.keys(), peers, (folder, { name }) => ({
    folder,
    user: name,
  }));
  return [
    ...oneOf(
      turn,
      3,
      shares.map((share) => ({ ...share, kind: "shareWithUser" })),
    ),
    ...oneOf(
      turn,
      3,
      shares.map((share) => ({ ...share, kind: "revokeUser" })),
    ),
  ];
}

/** A group gets to read a folder in two of five cases, and to write in it else. */
function grantChoices(
  { next, pick, state }: Turn,
  shares: readonly { folder: string; group: string }[],
): readonly Choice[] {
  const possible = shares
    .map(
      (share) =>
        ({ ...share, kind: "shareWithGroup", level: "write" }) as const,
    )
    .filter((share) => canApply(state, share));
  if (possible.length === 0) return [];
  return [
    {
      choose: () => ({
        ...pick(possible),
        level: next() < 0.4 ? "read" : "write",
      }),
      weight: 2,
    },
  ];
}

function groupChoices(turn: Turn): readonly Choice[] {
  const { folders, groups, peers } = turn.state;
  const members = pairs(groups.keys(), peers, (group, { name }) => ({
    group,
    user: name,
  }));
  const shares = pairs(groups.keys(), folders.keys(), (group, folder) => ({
    folder,
    group,
  }));
  const choices: Choice[] = [];
  if (groups.size < MAX_GROUPS) {
    const group = `Group-${groups.size + 1}`;
    choices.push({ choose: () => ({ group, kind: "createGroup" }), weight: 2 });
  }
  return [
    ...choices,
    ...oneOf(
      turn,
      2,
      members.map((member) => ({ ...member, kind: "addToGroup" })),
    ),
    ...oneOf(
      turn,
      2,
      members.map((member) => ({ ...member, kind: "removeFromGroup" })),
    ),
    ...grantChoices(turn, shares),
    ...oneOf(
      turn,
      2,
      shares.map((share) => ({ ...share, kind: "revokeGroup" })),
    ),
  ];
}

/** Any install of any user; each user is as likely as the next. */
function anyDevice({ pick, state }: Turn) {
  const user = pick(state.users);
  return { device: pick(user.devices), user };
}

/** An edit by any device that can show the note, or else by Alice's first. */
async function chooseEdit(turn: Turn): Promise<ChaosOperation> {
  const { line, pick, state } = turn;
  const { model } = state.world;
  const [document, note] = pick([...state.documents]);
  const { device, user } = anyDevice(turn);
  const kind = "editDocument";
  if (!(await canOpenNote(state, user, device, note))) {
    const { name } = state.alice;
    return { device: name, document, kind, line: line(name, "edit") };
  }
  const tag = model.canWrite(user.userId, note.documentId)
    ? "edit"
    : "refused-edit";
  return {
    device: device.label,
    document,
    kind,
    line: line(user.name, tag),
  };
}

function deviceChoices(turn: Turn): readonly Choice[] {
  return [
    {
      choose: () => chooseEdit(turn),
      weight: 5,
    },
    {
      choose: () => ({
        device: anyDevice(turn).device.label,
        kind: "restartDevice",
      }),
      weight: 2,
    },
    ...oneOf(
      turn,
      1,
      turn.state.users.map(({ name }) => ({ kind: "newDevice", user: name })),
    ),
  ];
}

function faultChoices(turn: Turn): readonly Choice[] {
  const { line, pick, state } = turn;
  const documents = [...state.documents.keys()];
  const { name } = state.alice;
  return [
    { choose: () => ({ kind: "wipeKeyValueStore" }), weight: 3 },
    { choose: () => ({ kind: "rotateCursorKey" }), weight: 3 },
    {
      choose: () => ({
        device: anyDevice(turn).device.label,
        kind: "dropRealtimeHub",
      }),
      weight: 2,
    },
    {
      choose: () => ({
        document: pick(documents),
        kind: "corruptNewestUpdate",
      }),
      weight: 2,
    },
    {
      choose: () => ({
        document: pick(documents),
        kind: "restoreLostEdit",
        lostLine: line(name, "lost-before-restore"),
        resentLine: line(name, "resent-after-restore"),
      }),
      weight: 2,
    },
  ];
}

/**
 * Chooses the operations of a seeded run, one by one, from what can be done in
 * `state` at that moment. The same seed makes the same choices.
 */
export function createSeededChooser(
  state: ChaosState,
  seed: number,
): (step: number) => ChaosOperation | Promise<ChaosOperation> {
  const next = createSeededRng(seed);
  let edits = 0;
  return (step) => {
    const turn: Turn = {
      line(actor, tag) {
        edits += 1;
        return `step-${step}-rev-${edits}-${actor}-${tag}\n`;
      },
      next,
      pick(items) {
        const picked = items[Math.floor(next() * items.length)];
        if (picked === undefined) throw new Error("Nothing to pick from");
        return picked;
      },
      state,
    };
    const choices = [
      ...noteChoices(turn),
      ...shareChoices(turn),
      ...groupChoices(turn),
      ...deviceChoices(turn),
      ...faultChoices(turn),
    ];
    const total = choices.reduce((sum, { weight }) => sum + weight, 0);
    let cursor = next() * total;
    const chosen =
      choices.find(({ weight }) => {
        cursor -= weight;
        return cursor <= 0;
      }) ?? choices.at(-1);
    if (!chosen) throw new Error("A chaos run always has something to do");
    return chosen.choose();
  };
}
