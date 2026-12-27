import { expect, test } from "bun:test";
import { validateSeedSpec } from "./validateSeedSpec";

const seed = {
  schemaVersion: 10,
  identitySeedPhrase: "validated by the SDK",
};

test("seed validation rejects unsupported versions and malformed document data", () => {
  expect(() => validateSeedSpec(seed)).not.toThrow();
  for (const value of [
    null,
    { ...seed, schemaVersion: 3 },
    { ...seed, schemaVersion: 4 },
    { ...seed, schemaVersion: 5 },
    { ...seed, schemaVersion: 6 },
    { ...seed, schemaVersion: 7 },
    { ...seed, schemaVersion: 8 },
    { ...seed, schemaVersion: 9 },
    { ...seed, identitySeedPhrase: "" },
    { ...seed, files: {} },
    { ...seed, notes: [{ text: "" }] },
    { ...seed, contacts: [{ fields: { firstName: 42 } }] },
    { ...seed, files: [{ kind: "unknown", attachments: [] }] },
    {
      ...seed,
      files: [{ kind: "weight", attachments: [], rows: [{ weight: 61 }] }],
    },
  ]) {
    expect(() => validateSeedSpec(value)).toThrow();
  }
});

test("seed attachment references are local file names and row lists belong to trackers", () => {
  for (const file of [
    "../private.jpg",
    "/tmp/photo.jpg",
    "nested/photo.jpg",
    "nested\\photo.jpg",
  ]) {
    expect(() =>
      validateSeedSpec({
        ...seed,
        files: [
          { kind: "image", attachments: [{ file, mimeType: "image/jpeg" }] },
        ],
      }),
    ).toThrow();
  }
  expect(() =>
    validateSeedSpec({
      ...seed,
      files: [{ kind: "image", attachments: [], rows: [] }],
    }),
  ).toThrow();
});

test("seed groups name existing, named contacts once each, under distinct names", () => {
  const contact = (id: string) => ({
    id,
    fields: { firstName: id, lastName: "Reyes" },
  });
  const contacts = [contact("rosa"), contact("theo")];
  const family = { name: "Family", members: ["rosa", "theo"] };
  expect(() =>
    validateSeedSpec({ ...seed, contacts, groups: [family] }),
  ).not.toThrow();
  for (const value of [
    { ...seed, contacts: [{ fields: { firstName: "No id" } }] },
    { ...seed, contacts: [contact("rosa"), contact("rosa")] },
    { ...seed, contacts, groups: {} },
    { ...seed, contacts, groups: [{ ...family, name: "" }] },
    { ...seed, contacts, groups: [{ ...family, members: ["sam"] }] },
    { ...seed, contacts, groups: [{ ...family, members: ["rosa", "rosa"] }] },
    { ...seed, contacts, groups: [family, family] },
    { ...seed, contacts, groups: [{ ...family, name: "Admins" }] },
    { ...seed, contacts, groups: [{ ...family, name: " members " }] },
    {
      ...seed,
      contacts: [
        contact("rosa"),
        { id: "theo", fields: { firstName: "Theo" } },
      ],
      groups: [family],
    },
  ]) {
    expect(() => validateSeedSpec(value)).toThrow();
  }
});

test("seed avatars mark one image in the kind's photo gallery, and passcodes keep rows", () => {
  const photo = (extra: object = {}) => ({
    file: "drill.jpg",
    mimeType: "image/jpeg",
    slot: "equipment-photos",
    ...extra,
  });
  const tool = (attachments: readonly object[]) => ({
    ...seed,
    files: [{ kind: "tool", attachments }],
  });
  expect(() =>
    validateSeedSpec(tool([photo({ avatar: true }), photo()])),
  ).not.toThrow();
  expect(() =>
    validateSeedSpec({
      ...seed,
      files: [
        {
          kind: "passcode",
          fields: { title: "Alarm" },
          attachments: [],
          rows: [{ name: "Duress code", value: "2581", protected: "true" }],
        },
      ],
    }),
  ).not.toThrow();
  for (const value of [
    tool([photo({ avatar: true }), photo({ avatar: true })]),
    tool([photo({ avatar: false })]),
    tool([photo({ avatar: true, slot: "receipt-image" })]),
    tool([photo({ avatar: true, mimeType: "application/pdf" })]),
    {
      ...seed,
      files: [
        {
          kind: "image",
          attachments: [
            { file: "a.jpg", mimeType: "image/jpeg", avatar: true },
          ],
        },
      ],
    },
  ]) {
    expect(() => validateSeedSpec(value)).toThrow();
  }
});

test("seed folders grant seeded groups and take additions only from writers", () => {
  const contact = (id: string) => ({
    id,
    fields: { firstName: id, lastName: "Reyes" },
  });
  const contacts = [contact("rosa"), contact("sam")];
  const groups = [{ name: "Family", members: ["rosa"] }];
  const note = {
    text: "Plan",
    additions: [{ author: "rosa", text: "- Rosa: turkey" }],
  };
  const folder = {
    name: "Family",
    grants: [{ group: "Family", access: "write" }],
    notes: [note],
  };
  const withFolders = (folders: unknown) => ({
    ...seed,
    contacts,
    groups,
    folders,
  });
  expect(() => validateSeedSpec(withFolders([folder]))).not.toThrow();
  expect(() =>
    validateSeedSpec(withFolders([{ name: "Plain" }])),
  ).not.toThrow();
  const validCalendar = {
    name: "Family",
    color: "teal",
    timeZone: "America/Los_Angeles",
    events: [
      {
        title: "Sunday dinner",
        start: { kind: "firstWeekdayOfMonth", weekday: 0, monthOffset: -1 },
        allDay: false,
        startTime: "17:30",
        endTime: "20:00",
        repeat: "weekly",
      },
      {
        title: "Cabin weekend",
        start: { kind: "monthDay", day: 13 },
        durationDays: 2,
        allDay: true,
      },
    ],
  };
  expect(() =>
    validateSeedSpec(
      withFolders([
        { ...folder, calendars: [validCalendar] },
        {
          name: "Family Photos",
          grants: [{ group: "Family", access: "write" }],
          files: [
            {
              kind: "image",
              fields: { fileName: "Dinner.jpg" },
              attachments: [{ file: "dinner.jpg", mimeType: "image/jpeg" }],
            },
          ],
        },
      ]),
    ),
  ).not.toThrow();
  for (const folders of [
    {},
    [{ ...folder, name: "" }],
    [{ ...folder, name: "a/b" }],
    [{ ...folder, name: " Family" }],
    [folder, folder],
    [{ ...folder, grants: [{ group: "Friends", access: "write" }] }],
    [{ ...folder, grants: [{ group: "Family", access: "admin" }] }],
    [
      {
        ...folder,
        grants: [
          { group: "Family", access: "write" },
          { group: "Family", access: "read" },
        ],
      },
    ],
    [{ ...folder, grants: [{ group: "Family", access: "read" }] }],
    [{ ...folder, notes: [{ ...note, text: "" }] }],
    [
      {
        ...folder,
        notes: [{ ...note, additions: [{ author: "sam", text: "- Sam" }] }],
      },
    ],
    [
      {
        ...folder,
        notes: [{ ...note, additions: [{ author: "rosa", text: " " }] }],
      },
    ],
    [
      {
        ...folder,
        notes: [
          {
            ...note,
            additions: [...note.additions, { author: "rosa", text: "- pie" }],
          },
        ],
      },
    ],
    [{ ...folder, files: [{ kind: "unknown", attachments: [] }] }],
    [
      {
        ...folder,
        calendars: [
          {
            name: "Family",
            color: "magenta",
            timeZone: "America/Los_Angeles",
            events: [
              {
                title: "Dinner",
                start: { kind: "offsetDays", days: 0 },
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            name: "Family",
            color: "teal",
            timeZone: "Not/A_Zone",
            events: [
              {
                title: "Dinner",
                start: { kind: "offsetDays", days: 0 },
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            name: "Family",
            color: "teal",
            timeZone: "America/Los_Angeles",
            events: [],
          },
        ],
      },
    ],
    [{ ...folder, calendars: [validCalendar, validCalendar] }],
    [
      {
        ...folder,
        calendars: [
          {
            ...validCalendar,
            events: [
              {
                title: "Bad repeat",
                start: { kind: "offsetDays", days: 0 },
                repeatInterval: 2,
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            ...validCalendar,
            events: [
              {
                title: "Backwards time",
                start: { kind: "offsetDays", days: 0 },
                allDay: false,
                startTime: "18:00",
                endTime: "17:00",
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            ...validCalendar,
            events: [
              {
                title: "All day with time",
                start: { kind: "offsetDays", days: 0 },
                allDay: true,
                startTime: "09:00",
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            ...validCalendar,
            events: [
              {
                title: "Bad month day",
                start: { kind: "monthDay", day: 29 },
              },
            ],
          },
        ],
      },
    ],
    [
      {
        ...folder,
        calendars: [
          {
            ...validCalendar,
            events: [
              {
                title: "Bad weekday",
                start: { kind: "firstWeekdayOfMonth", weekday: 7 },
              },
            ],
          },
        ],
      },
    ],
  ]) {
    expect(() => validateSeedSpec(withFolders(folders))).toThrow();
  }
});

test("seed folder files take members' fields and rows only from writers", () => {
  const contact = (id: string) => ({
    id,
    fields: { firstName: id, lastName: "Reyes" },
  });
  const withFiles = (files: unknown, access = "write") => ({
    ...seed,
    contacts: [contact("rosa"), contact("sam")],
    groups: [{ name: "Family", members: ["rosa"] }],
    folders: [{ name: "Family", grants: [{ group: "Family", access }], files }],
  });
  const policy = {
    kind: "insurance_policy",
    fields: { insurer: "Cedar Hollow Mutual" },
    attachments: [],
  };
  const todo = {
    kind: "todo_list",
    fields: { listName: "Porch railing" },
    attachments: [],
    rows: [{ text: "Order rails", order: "1" }],
  };
  const sets = { author: "rosa", fields: { policyNumber: "CHM-1" } };
  const adds = { author: "rosa", rows: [{ text: "Stain", order: "2" }] };
  expect(() =>
    validateSeedSpec(
      withFiles([
        // A member may add more than once, and both fields and rows at once.
        {
          ...policy,
          additions: [sets, { ...sets, fields: { agentName: "L" } }],
        },
        { ...todo, additions: [adds, { ...sets, ...adds }] },
        { ...todo, additions: [] },
      ]),
    ),
  ).not.toThrow();
  for (const files of [
    [{ ...policy, additions: {} }],
    [{ ...policy, additions: [{ ...sets, author: "sam" }] }],
    [{ ...policy, additions: [{ author: "rosa" }] }],
    [{ ...policy, additions: [{ author: "rosa", fields: {} }] }],
    [{ ...policy, additions: [{ author: "rosa", fields: {}, rows: [] }] }],
    [{ ...policy, additions: [{ ...sets, fields: { policyNumber: 1 } }] }],
    // A field never returns to a value it held: the owner's, or an earlier
    // addition's, even when another value came between.
    [{ ...policy, additions: [{ ...sets, fields: policy.fields }] }],
    [{ ...policy, additions: [sets, sets] }],
    [
      {
        ...policy,
        additions: [sets, { ...sets, fields: { policyNumber: "CHM-2" } }, sets],
      },
    ],
    // Rows belong only to the kinds that have them, even an empty list.
    [{ ...policy, additions: [adds] }],
    [{ ...policy, additions: [{ ...sets, rows: [] }] }],
    [{ ...todo, additions: [{ author: "rosa", rows: [{}] }] }],
    [{ ...todo, additions: [{ author: "rosa", rows: [{ text: 1 }] }] }],
    [{ ...todo, additions: [{ author: "rosa", rows: {} }] }],
  ]) {
    expect(() => validateSeedSpec(withFiles(files))).toThrow();
  }
  // A group that can only read cannot add to a file.
  expect(() =>
    validateSeedSpec(withFiles([{ ...policy, additions: [sets] }], "read")),
  ).toThrow();
});
