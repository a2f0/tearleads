import { expect, test } from "bun:test";
import { validateSeedSpec } from "./validateSeedSpec";

const seed = {
  schemaVersion: 9,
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
