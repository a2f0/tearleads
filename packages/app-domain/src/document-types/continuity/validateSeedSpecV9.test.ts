import { expect, test } from "bun:test";
import { validateSeedSpec } from "./validateSeedSpec";

const seed = {
  schemaVersion: 10,
  identitySeedPhrase: "validated by the SDK",
};

test("schema v9 accepts contact rows, file text, new row kinds, and nested folders with inherited grants", () => {
  const contacts = [
    {
      id: "rosa",
      fields: { firstName: "Rosa", lastName: "Reyes" },
      rows: [
        {
          recordType: "postalAddress",
          label: "Home",
          street: "88 Juniper Lane",
          locality: "Port Alder",
          region: "CS",
          postalCode: "98001",
          countryCode: "US",
        },
      ],
    },
  ];
  const valid = {
    ...seed,
    contacts,
    groups: [{ name: "Family", members: ["rosa"] }],
    files: [
      {
        kind: "vehicle",
        fields: { year: "2021", make: "Vespera", model: "Ridgeway" },
        attachments: [],
        rows: [{ serviceDate: "2026-04-01", work: "Oil change" }],
      },
      {
        kind: "medication",
        fields: { medicationName: "Cetirizine" },
        attachments: [],
        rows: [{ takenAt: "2026-09-20T08:00", dose: "10 mg" }],
      },
      {
        kind: "env_file",
        fields: { fileName: ".env.local" },
        attachments: [],
        rows: [{ key: "API_URL", value: "https://api.example" }],
      },
      {
        kind: "json_file",
        fields: { fileName: "tokens.json" },
        attachments: [],
        text: '{"ok":true}\n',
      },
    ],
    folders: [
      {
        name: "Family",
        grants: [{ group: "Family", access: "write" }],
        folders: [
          {
            name: "Trips",
            folders: [
              {
                name: "Lake Kestrel",
                notes: [
                  {
                    text: "Ferry\nTake the 10:15",
                    additions: [{ author: "rosa", text: "- Rosa: snacks" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  expect(() => validateSeedSpec(valid)).not.toThrow();
  for (const invalid of [
    {
      ...valid,
      organizationName: "",
    },
    {
      ...valid,
      organizationName: "   ",
    },
    {
      ...valid,
      notes: [
        { id: "dup-id", text: "One" },
        { id: "dup-id", text: "Two" },
      ],
    },
    {
      ...valid,
      files: [
        {
          kind: "todo_list",
          fields: { title: "Bad offset" },
          attachments: [],
          rows: [{ title: "Item", dueOffsetDays: "tomorrow" }],
        },
      ],
    },
    {
      ...valid,
      files: [
        {
          kind: "todo_list",
          fields: { title: "Bad parent" },
          attachments: [],
          rows: [{ title: "Item", parentRef: "nonexistent" }],
        },
      ],
    },
    {
      ...valid,
      files: [
        {
          kind: "todo_list",
          fields: { title: "Bad assignee" },
          attachments: [],
          rows: [{ title: "Item", assigneeContact: "stranger" }],
        },
      ],
    },
    {
      ...valid,
      folders: [{ name: "BadIcon", icon: "plain-icon" }],
    },
    {
      ...valid,
      folders: [{ name: "EmptyLinks", linkedDocuments: [] }],
    },
    {
      ...valid,
      externalShares: [
        {
          owner: "unknown",
          organizationName: "Org",
          folders: [{ name: "Shared", access: "read" }],
        },
      ],
    },
    {
      ...valid,
      externalShares: [
        {
          owner: "rosa",
          organizationName: "Org",
          folders: [
            {
              name: "Shared",
              access: "read",
              files: [
                {
                  kind: "todo_list",
                  fields: { listName: "Shared tasks" },
                  attachments: [],
                  rows: [{ text: "Item", assigneeContact: "rosa" }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      ...valid,
      contacts: [{ id: "rosa", fields: { firstName: "Rosa" }, rows: [1] }],
    },
    {
      ...valid,
      contacts: [
        {
          id: "rosa",
          fields: { firstName: "Rosa", lastName: "Reyes" },
          rows: [{ street: "88 Juniper Lane" }],
        },
      ],
    },
    {
      ...valid,
      files: [{ kind: "json_file", attachments: [], text: 42 }],
    },
    {
      ...valid,
      files: [{ kind: "vehicle", attachments: [], text: "ignored" }],
    },
    {
      ...valid,
      folders: [
        {
          name: "Family",
          folders: [{ name: "Health" }, { name: "Health" }],
        },
      ],
    },
    // Without an ancestor write grant, a member cannot add to a nested note.
    {
      ...valid,
      folders: [
        {
          name: "Family",
          grants: [{ group: "Family", access: "read" }],
          folders: [
            {
              name: "Trips",
              notes: [
                {
                  text: "Ferry",
                  additions: [{ author: "rosa", text: "Denied" }],
                },
              ],
            },
          ],
        },
      ],
    },
  ]) {
    expect(() => validateSeedSpec(invalid)).toThrow();
  }
});

test("v9 normalization resolves calendar exdates, repeatUntil, additions, and todo parentRef/dueOffsetDays", async () => {
  const { resolveSeedCalendarAdditions, resolveSeedCalendarDocument } =
    await import("./seedCalendar");
  const { seedFileDocument } = await import("./seedDocuments");

  const calendar = {
    additions: [
      {
        author: "rosa",
        events: [
          {
            allDay: false,
            endTime: "09:45",
            exdates: [{ days: 14, kind: "offsetDays" as const }],
            repeat: "weekdays" as const,
            repeatUntil: { days: 21, kind: "offsetDays" as const },
            start: { days: 1, kind: "offsetDays" as const },
            startTime: "09:00",
            title: "Clinic follow-up",
          },
        ],
      },
    ],
    color: "blue" as const,
    events: [
      {
        allDay: true,
        durationDays: 1,
        exdates: [{ days: 7, kind: "offsetDays" as const }],
        repeat: "weekly" as const,
        repeatUntil: { days: 28, kind: "offsetDays" as const },
        start: { days: 0, kind: "offsetDays" as const },
        title: "Weekly standup",
      },
    ],
    name: "Family Calendar",
    timeZone: "America/Los_Angeles",
  };
  const calDoc = resolveSeedCalendarDocument(calendar, "folder/0/calendar/0", {
    referenceDate: "2026-04-01",
  });
  expect(calDoc.rows?.[0]).toMatchObject({
    exdates: "2026-04-08",
    repeatUntil: "2026-04-29",
  });

  const [calAddition] = resolveSeedCalendarAdditions(calendar, {
    referenceDate: "2026-04-01",
  });
  expect(calAddition?.author).toBe("rosa");
  expect(calAddition?.rows[0]).toMatchObject({
    exdates: "2026-04-15",
    repeatUntil: "2026-04-22",
    startDate: "2026-04-02",
  });

  const todoFile = {
    attachments: [],
    fields: { title: "Weekend Prep" },
    kind: "todo_list" as const,
    rows: [
      { dueOffsetDays: "3", id: "parent-1", title: "Pack cabin bag" },
      {
        assigneeContact: "rosa",
        dueOffsetDays: "1",
        parentRef: "parent-1",
        title: "Charge headlamp",
      },
    ],
  };
  const unresolvedTodo = seedFileDocument(todoFile, "file/0", "2026-04-01");
  expect(unresolvedTodo.rows?.[0]).toMatchObject({ dueDate: "2026-04-04" });
  expect(unresolvedTodo.rows?.[1]).toEqual({
    dueDate: "2026-04-02",
    title: "Charge headlamp",
  });

  const resolvedTodo = seedFileDocument(todoFile, "file/0", "2026-04-01", {
    resolveAssignee: (cid) => (cid === "rosa" ? "user-rosa" : undefined),
    resolveParentId: (ref) => (ref === "parent-1" ? "row-uuid-1" : undefined),
  });
  expect(resolvedTodo.rows?.[1]).toMatchObject({
    assignee: "user-rosa",
    dueDate: "2026-04-02",
    parentId: "row-uuid-1",
  });
});

test("schema v10 validates direct user grants, co-admins, and delegated grantedBy", () => {
  const contacts = [
    { id: "daniel", fields: { firstName: "Daniel", lastName: "Okafor" } },
    { id: "sam", fields: { firstName: "Sam", lastName: "Whitfield" } },
    { id: "marcus", fields: { firstName: "Marcus", lastName: "Bell" } },
    { id: "nameless", fields: { firstName: "OnlyFirst" } },
  ];
  const valid = {
    ...seed,
    owner: { id: "maya", fields: { firstName: "Maya", lastName: "Reyes" } },
    contacts,
    groups: [{ name: "Family", members: ["daniel"] }],
    admins: ["daniel"],
    folders: [
      {
        name: "Workshop",
        grants: [
          { group: "Family", access: "read", grantedBy: "daniel" },
          { user: "sam", access: "write", grantedBy: "daniel" },
        ],
        notes: [
          {
            text: "Millwork\n- Maya",
            additions: [{ author: "sam", text: "- Sam" }],
          },
        ],
        folders: [
          {
            name: "Plans",
            notes: [
              {
                text: "Cut list\n- Maya",
                additions: [{ author: "sam", text: "- Sam nested" }],
              },
            ],
          },
        ],
      },
      {
        name: "Routes",
        grants: [{ user: "marcus", access: "read" }],
      },
    ],
  };
  expect(() => validateSeedSpec(valid)).not.toThrow();

  for (const invalid of [
    { ...valid, admins: [] },
    { ...valid, admins: ["daniel", "daniel"] },
    { ...valid, admins: ["maya"] },
    { ...valid, admins: ["ghost"] },
    { ...valid, admins: ["nameless"] },
    {
      ...valid,
      folders: [
        {
          name: "Bad",
          grants: [{ group: "Family", user: "sam", access: "read" }],
        },
      ],
    },
    {
      ...valid,
      folders: [{ name: "Bad", grants: [{ access: "read" }] }],
    },
    {
      ...valid,
      folders: [{ name: "Bad", grants: [{ user: "maya", access: "read" }] }],
    },
    {
      ...valid,
      folders: [
        { name: "Bad", grants: [{ user: "nameless", access: "read" }] },
      ],
    },
    {
      ...valid,
      folders: [
        {
          name: "Bad",
          grants: [
            { user: "sam", access: "read" },
            { user: "sam", access: "write" },
          ],
        },
      ],
    },
    {
      ...valid,
      folders: [
        {
          name: "Bad",
          grants: [{ user: "sam", access: "read", grantedBy: "marcus" }],
        },
      ],
    },
    {
      ...valid,
      folders: [
        {
          name: "ReadOnly",
          grants: [{ user: "marcus", access: "read" }],
          notes: [
            {
              text: "Locked",
              additions: [{ author: "marcus", text: "- Denied" }],
            },
          ],
        },
      ],
    },
  ]) {
    expect(() => validateSeedSpec(invalid)).toThrow();
  }
});
