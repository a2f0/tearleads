import { describe, expect, it } from "bun:test";
import {
  addDaysIso,
  expandCalendarOccurrences,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { GENERIC_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/generic-file/genericFileDocumentDefinition";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  addTodoDays,
  nextTodoOccurrence,
  todoDueStatus,
} from "@tearleads/app-domain/document-types/todo-list/todoRecurrence";
import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import { FileIcon, UserIcon } from "../components/icons/themedIcons";
import { getDocumentFileImporter } from "./importers";
import {
  CREATABLE_DOCUMENT_TYPE_DEFINITIONS,
  DOCUMENT_TYPE_DEFINITIONS,
  isFileBackedDocumentKind,
} from "./registry";
import {
  getDocumentAvatarFallbackIcon,
  getDocumentTypeIconForKind,
} from "./shared/documentTypeIcons";

describe("document projector Rust parity and icon coverage", () => {
  it("registers an explicit icon for every projector kind and photo avatar", () => {
    for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
      const icon = getDocumentTypeIconForKind(definition.kind);
      if (definition.kind === GENERIC_FILE_DOCUMENT_KIND) {
        expect(icon).toBe(FileIcon);
      } else {
        expect(icon).not.toBe(FileIcon);
      }
      if (definition.photos !== undefined) {
        expect(getDocumentAvatarFallbackIcon(definition.kind)).not.toBe(
          FileIcon,
        );
      }
    }
    expect(getDocumentAvatarFallbackIcon("contact")).toBe(UserIcon);
  });

  it("keeps Rust classifyDocumentKind in sync with registry sets", () => {
    const client = getRustDocumentProjectorClient();
    const creatableKinds = new Set(
      CREATABLE_DOCUMENT_TYPE_DEFINITIONS.map((def) => def.kind),
    );
    for (const definition of DOCUMENT_TYPE_DEFINITIONS) {
      const classified = client.classifyDocumentKind({ kind: definition.kind });
      expect(classified.isCreatable).toBe(creatableKinds.has(definition.kind));
      expect(classified.isFileBacked).toBe(
        isFileBackedDocumentKind(definition.kind),
      );
    }
  });

  it("maps every Rust file-import classification to a registered kind and importer", () => {
    const client = getRustDocumentProjectorClient();
    const registeredKinds = new Set<string>(
      DOCUMENT_TYPE_DEFINITIONS.map((def) => def.kind),
    );
    const samples = [
      { declaredMimeType: "image/png", fileName: "photo.png" },
      { declaredMimeType: "audio/mpeg", fileName: "clip.mp3" },
      { declaredMimeType: "video/mp4", fileName: "movie.mp4" },
      { declaredMimeType: "application/pdf", fileName: "doc.pdf" },
      { declaredMimeType: "application/json", fileName: "config.json" },
      { declaredMimeType: "text/plain", fileName: ".env.local" },
      { declaredMimeType: "text/markdown", fileName: "readme.md" },
      { declaredMimeType: "text/plain", fileName: "notes.txt" },
      { declaredMimeType: "application/octet-stream", fileName: "archive.bin" },
    ];
    for (const sample of samples) {
      const classified = client.classifyDocumentFileImport(sample);
      expect(registeredKinds.has(classified.documentKind)).toBe(true);
      const file = new File(["x"], sample.fileName, {
        type: sample.declaredMimeType,
      });
      expect(getDocumentFileImporter(file).documentKind).toBe(
        classified.documentKind,
      );
    }
  });

  it("rejects leading-plus dates and safely clamps large limits and non-finite deltas", () => {
    expect(todoDueStatus("+123-01-01", "2026-03-06")).toBe("none");
    expect(todoDueStatus("2024-+1-+5", "2026-03-06")).toBe("none");
    expect(nextTodoOccurrence("+123-01-01", "daily", "2026-03-06")).toBe(
      "2026-03-07",
    );
    expect(addDaysIso("2026-03-06", Number.NaN)).toBe("2026-03-06");
    expect(addTodoDays("2026-03-06", Number.POSITIVE_INFINITY)).toBe(
      "2026-03-06",
    );

    const occurrences = expandCalendarOccurrences(
      {
        allDay: true,
        endDate: "2026-01-01",
        endTime: null,
        exdates: [],
        repeat: "daily",
        repeatInterval: 1,
        repeatUntil: null,
        startDate: "2026-01-01",
        startTime: null,
      },
      "2026-01-01",
      "2026-01-05",
      "ev",
      2 ** 32,
    );
    expect(occurrences.length).toBe(5);
  });
});
