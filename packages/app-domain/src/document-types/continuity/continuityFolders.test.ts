import { expect, test } from "bun:test";
import {
  appendNoteAddition,
  continuityFolders,
  pendingFileAddition,
} from "./continuityFolders";

test("a note addition goes on its own line, once", () => {
  expect(appendNoteAddition("Plan\n- Maya: flan", "- Rosa: turkey")).toBe(
    "Plan\n- Maya: flan\n- Rosa: turkey",
  );
  expect(appendNoteAddition("Plan\n", "- Rosa: turkey")).toBe(
    "Plan\n- Rosa: turkey",
  );
  expect(appendNoteAddition("", "- Rosa: turkey")).toBe("- Rosa: turkey");
  // A rerun finds the line wherever later edits moved it.
  expect(
    appendNoteAddition(
      "Plan\n- Rosa: turkey\n- Daniel: cider",
      "- Rosa: turkey",
    ),
  ).toBeNull();
  // A line that only starts the same is not the addition.
  expect(
    appendNoteAddition("Plan\n- Rosa: turkey and pie", "- Rosa: turkey"),
  ).toBe("Plan\n- Rosa: turkey and pie\n- Rosa: turkey");
  expect(appendNoteAddition("a\nb\nc", "b\nc")).toBeNull();
  expect(appendNoteAddition("a\nb\nx\nc", "b\nc")).toBe("a\nb\nx\nc\nb\nc");
});

test("folder notes, files, and calendars are keyed by folder and position, with defaults", () => {
  expect(
    continuityFolders(
      {
        schemaVersion: 10,
        identitySeedPhrase: "phrase",
        folders: [
          { name: "Empty" },
          {
            name: "Family",
            grants: [{ group: "Family", access: "write" }],
            notes: [{ text: "One" }, { text: "Two", additions: [] }],
            files: [
              {
                kind: "image",
                fields: { fileName: "Dinner.jpg" },
                attachments: [
                  { file: "household-dinner.jpg", mimeType: "image/jpeg" },
                ],
              },
            ],
            calendars: [
              {
                name: "Family",
                color: "teal",
                timeZone: "America/Los_Angeles",
                events: [
                  {
                    title: "Check-in",
                    start: { kind: "offsetDays", days: 0 },
                    allDay: true,
                  },
                ],
              },
            ],
          },
        ],
      },
      { referenceDate: "2026-12-01" },
    ),
  ).toEqual([
    {
      name: "Empty",
      grants: [],
      notes: [],
      files: [],
      calendars: [],
      folders: [],
    },
    {
      name: "Family",
      grants: [{ group: "Family", access: "write" }],
      notes: [
        {
          document: {
            key: "folder/1/note/0",
            kind: "note",
            text: "One",
            attachments: [],
          },
          additions: [],
        },
        {
          document: {
            key: "folder/1/note/1",
            kind: "note",
            text: "Two",
            attachments: [],
          },
          additions: [],
        },
      ],
      files: [
        {
          document: {
            key: "folder/1/file/0",
            kind: "image",
            fields: { fileName: "Dinner.jpg" },
            rows: undefined,
            attachments: [
              { file: "household-dinner.jpg", mimeType: "image/jpeg" },
            ],
          },
          additions: [],
        },
      ],
      calendars: [
        {
          document: {
            key: "folder/1/calendar/0",
            kind: "calendar",
            fields: {
              calendarName: "Family",
              color: "teal",
              description: "",
              timeZone: "America/Los_Angeles",
            },
            relativeDates: {
              rowKeys: ["startDate", "endDate", "exdates", "repeatUntil"],
              seedTagBasis: {
                events: [
                  {
                    title: "Check-in",
                    start: { kind: "offsetDays", days: 0 },
                    allDay: true,
                  },
                ],
                fields: {
                  calendarName: "Family",
                  color: "teal",
                  description: "",
                  timeZone: "America/Los_Angeles",
                },
                key: "folder/1/calendar/0",
                kind: "calendar",
              },
            },
            rows: [
              {
                allDay: "true",
                endDate: "2026-12-01",
                endTime: "",
                exdates: "",
                location: "",
                notes: "",
                repeat: "",
                repeatInterval: "",
                repeatUntil: "",
                startDate: "2026-12-01",
                startTime: "",
                timeZone: "America/Los_Angeles",
                title: "Check-in",
              },
            ],
            attachments: [],
          },
          additions: [],
        },
      ],
      folders: [],
    },
  ]);
});

test("nested folders carry hierarchical document keys", () => {
  const [family] = continuityFolders({
    schemaVersion: 10,
    identitySeedPhrase: "phrase",
    folders: [
      {
        name: "Family",
        folders: [
          {
            name: "Trips",
            folders: [
              {
                name: "Lake Kestrel",
                notes: [{ text: "Directions" }],
                files: [
                  {
                    kind: "json_file",
                    fields: { fileName: "tokens.json" },
                    attachments: [],
                    text: '{"a":1}\n',
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const lake = family?.folders[0]?.folders[0];
  expect(lake?.name).toBe("Lake Kestrel");
  expect(lake?.notes[0]?.document.key).toBe(
    "folder/0/folder/0/folder/0/note/0",
  );
  expect(lake?.files[0]?.document.key).toBe(
    "folder/0/folder/0/folder/0/file/0",
  );
  expect(lake?.files[0]?.document.text).toBe('{"a":1}\n');
});

test("a folder file keeps each member's additions apart from the owner's document", () => {
  const [folder] = continuityFolders({
    schemaVersion: 10,
    identitySeedPhrase: "phrase",
    folders: [
      {
        name: "Family",
        files: [
          {
            kind: "blood_pressure",
            fields: { trackerName: "Dad's Blood Pressure" },
            attachments: [],
            rows: [
              { measuredAt: "2026-09-08T10:15:00-07:00", systolic: "138" },
            ],
            additions: [
              { author: "rosa", fields: { trackerName: "Dad" } },
              {
                author: "carlos",
                rows: [
                  { measuredAt: "2026-09-12T07:10:00-07:00", systolic: "134" },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const [file] = folder?.files ?? [];
  // The owner's document carries no additions, so they never change its tag.
  expect(file?.document).toEqual({
    key: "folder/0/file/0",
    kind: "blood_pressure",
    fields: { trackerName: "Dad's Blood Pressure" },
    rows: [{ measuredAt: "2026-09-08T10:15:00", systolic: "138" }],
    attachments: [],
  });
  // A member's reading stores the recorded wall clock, as the owner's does.
  expect(file?.additions).toEqual([
    { author: "rosa", fields: { trackerName: "Dad" } },
    {
      author: "carlos",
      rows: [{ measuredAt: "2026-09-12T07:10:00", systolic: "134" }],
    },
  ]);
});

test("a file addition is what the file still lacks, and nothing once it is in", () => {
  const current = {
    fields: { insurer: "Cedar Hollow Mutual", policyNumber: "CHM-1" },
    rows: [
      { fields: { text: "Order rails", order: "1", completedAt: "" } },
      { fields: { text: "Stain", order: "2" } },
    ],
  };
  expect(
    pendingFileAddition(current, {
      fields: { policyNumber: "CHM-1", agentName: "Lena" },
      rows: [
        { text: "Stain", order: "2" },
        { text: "Stain", order: "3" },
      ],
    }),
  ).toEqual({
    fields: { agentName: "Lena" },
    rows: [{ text: "Stain", order: "3" }],
  });
  // A stored row may hold more cells than the addition named.
  expect(
    pendingFileAddition(current, {
      fields: { insurer: "Cedar Hollow Mutual" },
      rows: [{ text: "Order rails" }],
    }),
  ).toBeNull();
  expect(pendingFileAddition(current, {})).toBeNull();
  // A changed value is set again.
  expect(
    pendingFileAddition(current, { fields: { policyNumber: "CHM-2" } }),
  ).toEqual({ fields: { policyNumber: "CHM-2" }, rows: [] });
});

test("a field a later addition overwrote is not put back on a rerun", () => {
  const first = { fields: { agentName: "Lena", agentPhone: "555-0101" } };
  const second = { fields: { agentName: "Lena Whitlock" } };
  // A fresh file takes both in order: the first writes its own value.
  const fresh = { fields: {}, rows: [] };
  expect(pendingFileAddition(fresh, first, [second])).toEqual({
    fields: first.fields,
    rows: [],
  });
  // Once both are in, the first has nothing left to write.
  const seeded = {
    fields: { agentName: "Lena Whitlock", agentPhone: "555-0101" },
    rows: [],
  };
  expect(pendingFileAddition(seeded, first, [second])).toBeNull();
  expect(pendingFileAddition(seeded, second)).toBeNull();
  // Without the later addition, the earlier value would be set again.
  expect(pendingFileAddition(seeded, first)).toEqual({
    fields: { agentName: "Lena" },
    rows: [],
  });
  // A value neither addition wrote is still replaced, in order.
  const edited = { fields: { agentName: "Someone else" }, rows: [] };
  expect(pendingFileAddition(edited, first, [second])).toEqual({
    fields: first.fields,
    rows: [],
  });
});
