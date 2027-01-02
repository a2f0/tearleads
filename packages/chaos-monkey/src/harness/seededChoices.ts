import { ROOT } from "./actors";
import { canApply } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import {
  type ChaosState,
  canOpenNote,
  isOffline,
  offlineDevices,
  placesOf,
} from "./chaosState";
import { filesOf } from "./fileHandlers";
import { foldersIn } from "./purgeHandlers";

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
  readonly step: number;
  /** How many steps the run takes after this one. */
  readonly left: number;
  readonly pick: <Item>(items: readonly Item[]) => Item;
  /** A line of text that no other edit of the run writes with this `tag`. */
  readonly line: (actor: string, tag: string) => string;
}

const MAX_FOLDERS = 4;
const MAX_GROUPS = 2;
const MAX_DOCUMENTS = 3;
const MAX_FILES = 2;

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

/** What each user could do to each place, whether they may or not. */
function noteChoices(turn: Turn): readonly Choice[] {
  const { line, state } = turn;
  const users = state.users.map(({ name }) => name);
  const folders = [...state.folders.keys()];
  const documents = [...state.documents.keys()];
  const deeds = pairs(users, folders, (actor, folder) => ({ actor, folder }));
  const moves = pairs(deeds, [ROOT, ...folders], (deed, parent) => ({
    ...deed,
    parent,
  }));
  const places = pairs(documents, deeds, (document, deed) => ({
    ...deed,
    document,
  }));
  const { purged } = state;
  const folder = `Folder-${folders.length + purged.folders.size + 1}`;
  const document = `note-${documents.length + purged.documents.size + 1}`;
  const lists: readonly (readonly [number, readonly ChaosOperation[]])[] = [
    [
      folders.length < MAX_FOLDERS ? 1 : 0,
      deeds.map(({ actor, folder: parent }) => ({
        actor,
        folder,
        kind: "createFolder",
        parent,
      })),
    ],
    [
      documents.length < MAX_DOCUMENTS ? 2 : 0,
      deeds.map((deed) => ({
        ...deed,
        document,
        kind: "createDocument",
        line: line(deed.actor, "create"),
      })),
    ],
    [2, places.map((place) => ({ ...place, kind: "linkDocument" }))],
    [2, places.map((place) => ({ ...place, kind: "unlinkDocument" }))],
    [2, moves.map((move) => ({ ...move, kind: "moveFolder" }))],
  ];
  return lists.flatMap(([weight, operations]) =>
    weight > 0 ? oneOf(turn, weight, operations) : [],
  );
}

/** Deletes for good, but leaves a note and a folder for the rest of the run. */
function purgeChoices(turn: Turn): readonly Choice[] {
  const { state } = turn;
  const users = state.users.map(({ name }) => name);
  const documents = [...state.documents.keys()];
  const folders = [...state.folders.keys()].filter((folder) => {
    const inside = foldersIn(state, folder).map(
      (name) => state.folders.get(name)?.id,
    );
    return documents.some((document) =>
      placesOf(state, document).some((id) => !inside.includes(id)),
    );
  });
  return [
    ...oneOf(
      turn,
      1,
      pairs(
        users,
        documents.length > 1 ? documents : [],
        (actor, document) => ({ actor, document, kind: "purgeDocument" }),
      ),
    ),
    ...oneOf(
      turn,
      1,
      pairs(users, folders, (actor, folder) => ({
        actor,
        folder,
        kind: "purgeFolder",
      })),
    ),
  ];
}

function fileChoices(turn: Turn): readonly Choice[] {
  const { line, state, step } = turn;
  const documents = [...state.documents.keys()];
  const places = pairs(labels(turn), documents, (device, document) => ({
    device,
    document,
  }));
  return [
    ...oneOf(
      turn,
      3,
      places
        .filter(({ document }) => filesOf(state, document).length < MAX_FILES)
        .map((place) => ({
          ...place,
          file: `file-${step}`,
          kind: "attachFile",
          line: line(place.device, "file"),
        })),
    ),
    ...oneOf(
      turn,
      1,
      places.flatMap((place) =>
        filesOf(state, place.document).map((file) => ({
          ...place,
          file,
          kind: "detachFile" as const,
        })),
      ),
    ),
  ];
}

function shareChoices(turn: Turn): readonly Choice[] {
  const { folders, peers, users } = turn.state;
  const deeds = pairs(folders.keys(), users, (folder, { name }) => ({
    actor: name,
    folder,
  }));
  const shares = pairs(deeds, peers, (deed, { name }) => ({
    ...deed,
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

/** Each level is as likely as the next. */
function grantChoices(
  { pick, state }: Turn,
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
        level: pick(["admin", "read", "write"] as const),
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
  let tag = "offline-edit";
  if (!isOffline(device)) {
    tag = model.canWrite(user.userId, note.documentId)
      ? "edit"
      : "refused-edit";
  }
  return {
    device: device.label,
    document,
    kind,
    line: line(user.name, tag),
  };
}

function labels({ state }: Turn): readonly string[] {
  return state.users.flatMap(({ devices }) =>
    devices.map(({ label }) => label),
  );
}

function networkChoices(turn: Turn): readonly Choice[] {
  const devices = labels(turn);
  // Each device that leaves needs a later step to return in.
  const mayLeave = offlineDevices(turn.state).length < turn.left;
  return [
    ...(mayLeave
      ? oneOf(
          turn,
          3,
          devices.map((device) => ({ device, kind: "goOffline" })),
        )
      : []),
    ...oneOf(
      turn,
      2,
      devices.map((device) => ({ device, kind: "goOnline" })),
    ),
  ];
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
      2,
      turn.state.users.map(({ name }) => ({ kind: "newDevice", user: name })),
    ),
    ...oneOf(
      turn,
      3,
      turn.state.users.flatMap(({ devices }) => {
        const names = devices.map(({ label }) => label);
        return pairs(names, names, (by, device) => ({
          by,
          device,
          kind: "removeDevice",
        }));
      }),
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
    ...oneOf(
      turn,
      2,
      labels(turn).map((device) => ({ device, kind: "dropRealtimeHub" })),
    ),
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
 * `state` at that moment. The same seed makes the same choices. The last steps
 * bring back every device that is still offline, so that the run ends with all of
 * them up to date.
 */
export function createSeededChooser(
  state: ChaosState,
  seed: number,
): (step: number, left: number) => ChaosOperation | Promise<ChaosOperation> {
  const next = createSeededRng(seed);
  return (step, left) => {
    const turn: Turn = {
      left,
      line: (actor, tag) => `step-${step}-${actor}-${tag}\n`,
      pick(items) {
        const picked = items[Math.floor(next() * items.length)];
        if (picked === undefined) throw new Error("Nothing to pick from");
        return picked;
      },
      state,
      step,
    };
    const away = offlineDevices(state);
    if (away.length > left) {
      return { device: turn.pick(away).label, kind: "goOnline" };
    }
    const choices = [
      ...noteChoices(turn),
      ...fileChoices(turn),
      ...purgeChoices(turn),
      ...shareChoices(turn),
      ...groupChoices(turn),
      ...deviceChoices(turn),
      ...networkChoices(turn),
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
