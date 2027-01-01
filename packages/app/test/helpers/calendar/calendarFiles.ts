import { expect } from "bun:test";
import { ICS_MIME_TYPE } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { SaveFileRequest } from "@tearleads/client-sdk";
import { fireEvent, type RenderResult, waitFor } from "@testing-library/react";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  renderPane,
} from "../pane/paneTestUtils";

/** Chooses an `.ics` file made of `lines` in a file input. */
export function chooseIcsFile(
  input: HTMLElement,
  name: string,
  lines: ReadonlyArray<string>,
): void {
  const file = new File([lines.join("\r\n")], name, { type: "text/calendar" });
  fireEvent.change(input, { target: { files: [file] } });
}

/**
 * A signed-in pane that keeps the files it saves. `savedCalendar` waits for the
 * only one and reads it as the calendar file `fileName`.
 */
export async function renderPaneWithFileSaver(): Promise<{
  readonly savedCalendar: (fileName: string) => Promise<string>;
  readonly view: RenderResult;
}> {
  const savedFiles: SaveFileRequest[] = [];
  const hostConfig = createTestHostConfig().withOverrides({
    createFileSaver: () => ({
      saveFile: async (request) => {
        savedFiles.push(request);
      },
    }),
  });
  const view = renderPane({ hostConfig });
  await generateIdentityAndWaitForDb(view);
  return {
    savedCalendar: async (fileName) => {
      await waitFor(() => expect(savedFiles).toHaveLength(1));
      expect(savedFiles[0]).toMatchObject({
        fileName,
        mimeType: ICS_MIME_TYPE,
      });
      return new TextDecoder().decode(savedFiles[0]?.data);
    },
    view,
  };
}
