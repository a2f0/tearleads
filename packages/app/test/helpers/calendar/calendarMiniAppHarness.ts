import { expect } from "bun:test";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  waitFor,
  within,
} from "@testing-library/react";
import { hasPendingPageDocumentWrites } from "../../../src/providers/db/pageDocumentWrites";
import {
  cleanupPaneTestEnvironment,
  clickPaneAppMenuItem,
  openExplorer,
  openExplorerNewStructuredDocumentRoute,
} from "../pane/paneTestUtils";

export async function resetCalendarPaneEnvironment(): Promise<void> {
  cleanup();
  globalThis.localStorage.clear();
  await cleanupPaneTestEnvironment();
}

export async function findCalendarWindow(
  view: Pick<RenderResult, "container">,
): Promise<HTMLElement> {
  let calendarWindow: HTMLElement | null = null;
  await waitFor(() => {
    const windows = Array.from(
      view.container.querySelectorAll<HTMLElement>(".window"),
    );
    calendarWindow =
      windows.find((win) =>
        within(win).queryByRole("button", { name: "Today" }),
      ) ?? null;
    expect(calendarWindow).toBeTruthy();
  });
  if (!calendarWindow) {
    throw new Error("Calendar window did not open.");
  }
  return calendarWindow;
}

export async function openCalendarWindow(
  view: RenderResult,
): Promise<HTMLElement> {
  fireEvent.contextMenu(view.getByRole("application"), {
    clientX: 140,
    clientY: 140,
  });
  clickPaneAppMenuItem(view, "Calendar");
  return findCalendarWindow(view);
}

export function getCalendarRoot(calendarWindow: HTMLElement): HTMLElement {
  const calendarRoot =
    calendarWindow.querySelector<HTMLElement>(".calendar-app");
  if (!calendarRoot) {
    throw new Error("Expected .calendar-app root.");
  }
  return calendarRoot;
}

export function getCalendarHeading(container: HTMLElement): string | null {
  return (
    container.querySelector(".calendar-toolbar-heading")?.textContent ?? null
  );
}

export async function findNamedDialog(
  view: RenderResult,
  name: string,
): Promise<HTMLElement> {
  return within(view.baseElement).findByRole("dialog", { name });
}

async function waitForEnabledInput(
  dialog: HTMLElement,
  label: string,
): Promise<HTMLInputElement> {
  return waitFor(() => {
    const input = within(dialog).getByLabelText(label);
    if (!(input instanceof HTMLInputElement)) {
      throw new Error(`Expected ${label} input.`);
    }
    expect(input.disabled).toBe(false);
    return input;
  });
}

export async function waitForNamedDialogWithInput(
  view: RenderResult,
  dialogName: string,
  inputLabel: string,
): Promise<{
  readonly dialog: HTMLElement;
  readonly input: HTMLInputElement;
}> {
  const dialog = await findNamedDialog(view, dialogName);
  const input = await waitForEnabledInput(dialog, inputLabel);
  return { dialog, input };
}

async function waitForDialogClosed(
  view: RenderResult,
  name?: string,
): Promise<void> {
  await waitFor(() =>
    expect(
      name
        ? within(view.baseElement).queryByRole("dialog", { name })
        : within(view.baseElement).queryByRole("dialog"),
    ).toBeNull(),
  );
}

export async function dismissDialogWithEscape(
  view: RenderResult,
): Promise<void> {
  fireEvent.keyDown(document, { key: "Escape" });
  await waitForDialogClosed(view);
}

export async function openExplorerStructuredDocEditor(
  view: RenderResult,
  documentTypeButtonName: string,
  firstTextboxName: string,
): Promise<{
  readonly explorer: HTMLElement;
  readonly firstInput: HTMLInputElement;
}> {
  const explorer = await openExplorer(view);
  const explorerPanel = within(explorer);
  await openExplorerNewStructuredDocumentRoute(explorer);
  fireEvent.click(
    explorerPanel.getByRole("button", { name: documentTypeButtonName }),
  );
  const firstInput = await waitFor(() => {
    const control = explorerPanel.getByRole<HTMLInputElement>("textbox", {
      name: firstTextboxName,
    });
    expect(control.disabled).toBe(false);
    return control;
  });
  return { explorer, firstInput };
}

export async function seedPassportInExplorer(
  view: RenderResult,
  options: {
    readonly closeExplorer?: boolean;
    readonly expirationDate: string;
    readonly fullName: string;
  },
): Promise<void> {
  const { explorer, firstInput: holderInput } =
    await openExplorerStructuredDocEditor(
      view,
      "Passport",
      "Passport full name",
    );
  const explorerPanel = within(explorer);
  fireEvent.change(holderInput, { target: { value: options.fullName } });
  fireEvent.change(explorerPanel.getByLabelText("Passport expiration date"), {
    target: { value: options.expirationDate },
  });
  await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));
  if (options.closeExplorer !== false) {
    fireEvent.click(
      explorerPanel.getByRole("button", { name: "Close window" }),
    );
    await waitFor(() =>
      expect(
        view.queryByRole("textbox", { name: "Passport full name" }),
      ).toBeNull(),
    );
  }
}

export async function submitNewCalendarDialog(
  view: RenderResult,
  calendarWindow: HTMLElement,
  name: string,
  options?: { readonly color?: string },
): Promise<void> {
  const { dialog, input } = await waitForNamedDialogWithInput(
    view,
    "New Calendar",
    "Calendar Name",
  );
  fireEvent.change(input, { target: { value: name } });
  if (options?.color) {
    fireEvent.click(within(dialog).getByRole("radio", { name: options.color }));
  }
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Create Calendar" }),
  );
  await waitFor(() =>
    expect(within(calendarWindow).getByLabelText(name)).toBeTruthy(),
  );
}

export async function createCalendarFromMiniApp(
  view: RenderResult,
  calendarWindow: HTMLElement,
  name: string,
  options?: { readonly color?: string },
): Promise<void> {
  const [newCalButton] = within(calendarWindow).getAllByRole("button", {
    name: "New Calendar",
  });
  if (!newCalButton) {
    throw new Error("Expected New Calendar button.");
  }
  fireEvent.click(newCalButton);
  await submitNewCalendarDialog(view, calendarWindow, name, options);
}

export async function createEventFromMiniApp(params: {
  readonly calendarName?: string;
  readonly calendarWindow: HTMLElement;
  readonly endDate?: string;
  readonly location?: string;
  readonly notes?: string;
  readonly startDate?: string;
  readonly title: string;
  readonly view: RenderResult;
  readonly waitForClose?: boolean;
}): Promise<void> {
  const {
    calendarName,
    calendarWindow,
    endDate,
    location,
    notes,
    startDate,
    title,
    view,
    waitForClose,
  } = params;
  const [newEventButton] = within(calendarWindow).getAllByRole("button", {
    name: "New Event",
  });
  if (!newEventButton) {
    throw new Error("Expected New Event button.");
  }
  fireEvent.click(newEventButton);
  const { dialog, input: titleInput } = await waitForNamedDialogWithInput(
    view,
    "New Event",
    "Event Title",
  );
  const dialogScope = within(dialog);
  if (calendarName !== undefined) {
    const calSelect = dialogScope.getByLabelText("Calendar");
    if (calSelect instanceof HTMLSelectElement) {
      const option = Array.from(calSelect.options).find(
        (opt) => opt.textContent === calendarName,
      );
      if (option) {
        fireEvent.change(calSelect, { target: { value: option.value } });
      }
    }
  }
  fireEvent.change(titleInput, { target: { value: title } });
  if (startDate !== undefined) {
    fireEvent.change(dialogScope.getByLabelText("Start Date"), {
      target: { value: startDate },
    });
  }
  const resolvedEndDate = endDate ?? startDate;
  if (resolvedEndDate !== undefined) {
    fireEvent.change(dialogScope.getByLabelText("End Date"), {
      target: { value: resolvedEndDate },
    });
  }
  if (location !== undefined) {
    fireEvent.change(dialogScope.getByLabelText("Location"), {
      target: { value: location },
    });
  }
  if (notes !== undefined) {
    fireEvent.change(dialogScope.getByLabelText("Notes"), {
      target: { value: notes },
    });
  }
  await waitFor(() =>
    expect(
      dialogScope.getByRole<HTMLButtonElement>("button", { name: "Add Event" })
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(dialogScope.getByRole("button", { name: "Add Event" }));
  if (waitForClose) {
    await waitForDialogClosed(view, "New Event");
  }
}

export function openContextMenuOn(
  view: RenderResult,
  target: Element,
  coords: { readonly clientX: number; readonly clientY: number } = {
    clientX: 200,
    clientY: 200,
  },
): HTMLElement {
  fireEvent.contextMenu(target, coords);
  const menu = view.baseElement.querySelector<HTMLElement>(".menu");
  if (!menu) {
    throw new Error("Expected context menu.");
  }
  return menu;
}

export async function openSlotNewEventDialog(
  view: RenderResult,
  calendarWindow: HTMLElement,
  dateIso: string,
  time: string,
): Promise<HTMLElement> {
  fireEvent.click(
    within(calendarWindow).getByRole("button", {
      name: `Add event on ${dateIso} at ${time}`,
    }),
  );
  return findNamedDialog(view, "New Event");
}

export async function clickContextMenuNewEvent(
  view: RenderResult,
  target: Element,
  coords?: { readonly clientX: number; readonly clientY: number },
): Promise<HTMLElement> {
  const menu = openContextMenuOn(view, target, coords);
  fireEvent.click(within(menu).getByRole("button", { name: "New Event" }));
  return findNamedDialog(view, "New Event");
}
