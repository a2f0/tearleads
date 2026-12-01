import { expect, test } from "bun:test";
import { appendNoteAddition, continuityFolders } from "./continuityFolders";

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
        schemaVersion: 6,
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
    { name: "Empty", grants: [], notes: [], files: [], calendars: [] },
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
          key: "folder/1/file/0",
          kind: "image",
          fields: { fileName: "Dinner.jpg" },
          rows: undefined,
          attachments: [
            { file: "household-dinner.jpg", mimeType: "image/jpeg" },
          ],
        },
      ],
      calendars: [
        {
          key: "folder/1/calendar/0",
          kind: "calendar",
          fields: {
            calendarName: "Family",
            color: "teal",
            description: "",
            timeZone: "America/Los_Angeles",
          },
          relativeDates: {
            rowKeys: ["startDate", "endDate"],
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
      ],
    },
  ]);
});
