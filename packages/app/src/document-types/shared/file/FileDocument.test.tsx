import { afterEach, expect, test } from "bun:test";
import type { DocumentAttachment } from "@tearleads/client-sdk";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { FileDocumentFields } from "./FileDocument";
import { resolveFileDocumentPdfPreview } from "./FileDocumentPdfPreview";
import { resolveFileDocumentPreviewCandidate } from "./FileDocumentPreview";

afterEach(cleanup);

// Edit and Download register into the pane's toolbar rather than the body, so
// tests render this probe to surface the registered actions as buttons — the
// same way WindowToolBar / RoutedPaneAppBar render them in the app.
function ToolbarProbe() {
  const actions = useWindowTitleBarActions();

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

const readFields = [
  { label: "File Type", value: "image/png" },
  { label: "Size", value: "1.2 kB" },
  { label: "Last Modified", value: "" },
];
const fileAttachment = (
  slotId: string,
  name: string,
  mimeType: string,
  byteLength: number,
): DocumentAttachment => ({
  byteLength,
  contentSha256: "1".repeat(64),
  mimeType,
  name,
  slotId,
});
const pngAttachment = fileAttachment("png-slot", "logo.png", "image/png", 1024);
const audioAttachment = fileAttachment(
  "audio-slot",
  "voice.mp3",
  "audio/mpeg",
  8192,
);
const videoAttachment = fileAttachment(
  "video-slot",
  "clip.mp4",
  "video/mp4",
  16_384,
);
const pdfAttachment = fileAttachment(
  "pdf-slot",
  "paper.pdf",
  "application/pdf",
  32_768,
);

function renderFields(
  overrides: Partial<Parameters<typeof FileDocumentFields>[0]> = {},
) {
  return render(
    <WindowMenuProvider>
      <ToolbarProbe />
      <FileDocumentFields
        canWrite
        downloadDisabled={false}
        downloadError={null}
        editDisabled={false}
        fileName="report.png"
        isEditing={false}
        onCommitFileName={() => undefined}
        onDownload={() => undefined}
        onToggleEditing={() => undefined}
        readFields={readFields}
        {...overrides}
      />
    </WindowMenuProvider>,
  );
}

test("view mode renders metadata as text with no editable inputs", () => {
  const view = renderFields();

  expect(view.getByText("image/png")).toBeTruthy();
  expect(view.getByText("1.2 kB")).toBeTruthy();
  expect(view.getByText("report.png")).toBeTruthy();
  // Nothing in the field list is an input while viewing.
  expect(view.queryByLabelText("File Name")).toBeNull();
  // An empty metadata field renders a placeholder, not a blank input.
  expect(view.getByText("—")).toBeTruthy();
});

test("edit and download live in the toolbar, not the body", async () => {
  const view = renderFields();

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Edit" })).toBeTruthy();
  });
  expect(view.getByRole("button", { name: "Download" })).toBeTruthy();
  // The actions moved to the pane toolbar; no in-body action row remains.
  expect(view.container.querySelector(".mini-app-actions")).toBeNull();
});

test("clicking the toolbar edit action toggles editing", async () => {
  const toggles: number[] = [];
  const view = renderFields({ onToggleEditing: () => toggles.push(1) });

  fireEvent.click(await view.findByRole("button", { name: "Edit" }));
  expect(toggles).toEqual([1]);
});

test("editing surfaces a Done action instead of Edit", async () => {
  const view = renderFields({ isEditing: true });

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Done" })).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
});

test("read-only (trashed) files hide the edit button but keep download", async () => {
  const view = renderFields({ hideEdit: true });

  // The edit affordance is removed entirely for a trashed document, not merely
  // disabled; downloading (a read action) stays available.
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Download" })).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
});

test("edit mode exposes only the file name as an editable input", () => {
  const view = renderFields({ isEditing: true });

  const nameInput = view.getByLabelText("File Name") as HTMLInputElement;
  expect(nameInput.value).toBe("report.png");
  // Metadata fields stay read-only text even while editing the name.
  expect(view.queryByLabelText("File Type")).toBeNull();
  expect(view.queryByLabelText("Size")).toBeNull();
  expect(view.getByText("image/png")).toBeTruthy();
});

test("committing a renamed file fires onCommitFileName on blur", () => {
  const commits: string[] = [];
  const view = renderFields({
    isEditing: true,
    onCommitFileName: (value) => commits.push(value),
  });

  const nameInput = view.getByLabelText("File Name");
  fireEvent.change(nameInput, { target: { value: "  renamed.png  " } });
  fireEvent.blur(nameInput);

  // The committed value is trimmed.
  expect(commits).toEqual(["renamed.png"]);
});

test("pressing Enter commits the rename", () => {
  const commits: string[] = [];
  const view = renderFields({
    isEditing: true,
    onCommitFileName: (value) => commits.push(value),
  });

  const nameInput = view.getByLabelText("File Name");
  nameInput.focus();
  fireEvent.change(nameInput, { target: { value: "renamed.png" } });
  fireEvent.keyDown(nameInput, { key: "Enter" });

  expect(commits).toEqual(["renamed.png"]);
});

test("an empty rename reverts instead of committing", () => {
  const commits: string[] = [];
  const view = renderFields({
    isEditing: true,
    onCommitFileName: (value) => commits.push(value),
  });

  const nameInput = view.getByLabelText("File Name") as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "   " } });
  fireEvent.blur(nameInput);

  expect(commits).toEqual([]);
  expect(nameInput.value).toBe("report.png");
});

test("download button invokes onDownload and disables when unavailable", async () => {
  const downloads: number[] = [];
  const view = renderFields({ onDownload: () => downloads.push(1) });

  fireEvent.click(await view.findByRole("button", { name: "Download" }));
  expect(downloads).toEqual([1]);

  cleanup();
  const disabledView = renderFields({ downloadDisabled: true });
  const disabledButton = (await disabledView.findByRole("button", {
    name: "Download",
  })) as HTMLButtonElement;
  expect(disabledButton.disabled).toBe(true);
});

test("surfaces a download error message", () => {
  const view = renderFields({
    downloadError:
      "This file's contents haven't downloaded to this device yet.",
  });

  expect(
    view.getByText(
      "This file's contents haven't downloaded to this device yet.",
    ),
  ).toBeTruthy();
});

test("resolves the latest local previewable attachment", () => {
  const candidate = resolveFileDocumentPreviewCandidate(
    [pngAttachment, audioAttachment, videoAttachment],
    {
      "audio-slot": "local-audio",
      "png-slot": "local-png",
      "video-slot": "local-video",
    },
  );

  expect(candidate).toEqual({
    attachment: videoAttachment,
    kind: "video",
    storageKey: "local-video",
  });
});

test("leaves a PDF to its own viewer when resolving an inline preview", () => {
  const candidate = resolveFileDocumentPreviewCandidate(
    [pngAttachment, pdfAttachment],
    { "pdf-slot": "local-pdf", "png-slot": "local-png" },
  );

  expect(candidate).toEqual({
    attachment: pngAttachment,
    kind: "image",
    storageKey: "local-png",
  });
});

test("resolves the latest local PDF without the automatic media size limit", () => {
  const largePdf = { ...pdfAttachment, byteLength: 40 * 1024 * 1024 };
  const preview = resolveFileDocumentPdfPreview([pdfAttachment, largePdf], {
    "pdf-slot": "local-pdf",
  });

  expect(preview).toEqual({
    attachment: largePdf,
    storageKey: "local-pdf",
  });
});

test("recognizes a parameterized PDF MIME type and requires local bytes", () => {
  const parameterized = {
    ...pdfAttachment,
    mimeType: "Application/PDF; version=1.7",
  };

  expect(
    resolveFileDocumentPdfPreview([parameterized], {
      "pdf-slot": "local-pdf",
    }),
  ).toEqual({ attachment: parameterized, storageKey: "local-pdf" });
  expect(resolveFileDocumentPdfPreview([parameterized], {})).toBeNull();
});

test("skips large local attachments when resolving an inline preview", () => {
  expect(
    resolveFileDocumentPreviewCandidate(
      [{ ...videoAttachment, byteLength: 5 * 1024 * 1024 + 1 }],
      { "video-slot": "local-video" },
    ),
  ).toBeNull();
});

test("renders the media preview above the metadata when a URL is available", () => {
  const view = renderFields({
    filePreview: {
      attachment: pngAttachment,
      content: { kind: "image", status: "ready", url: "blob:png-preview" },
      kind: "image",
    },
  });

  const image = view.getByRole("img", { name: "logo.png" });
  expect(image.getAttribute("src")).toBe("blob:png-preview");

  // The preview must render before the metadata: a media viewer leads with the
  // media, not the MIME type / size rows.
  const previewPanel = view.getByLabelText("File preview");
  const mimeType = view.getByText("image/png");
  expect(
    previewPanel.compareDocumentPosition(mimeType) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // ...and it claims the pane's spare height, so the metadata sits under the
  // picture rather than above a dead band at the foot.
  expect(
    view.container.querySelector(".file-document-fields--fill"),
  ).toBeTruthy();
});

test("clicking an image preview opens the shared image viewer", () => {
  let downloads = 0;
  const view = renderFields({
    filePreview: {
      attachment: pngAttachment,
      content: { kind: "image", status: "ready", url: "blob:png-preview" },
      kind: "image",
    },
    onDownload: () => {
      downloads += 1;
    },
  });

  fireEvent.click(view.getByRole("button", { name: "Open full screen" }));

  const viewer = view.getByRole("dialog");
  expect(
    viewer.querySelector<HTMLImageElement>('img[alt="logo.png"]')?.src,
  ).toContain("blob:png-preview");
  fireEvent.click(within(viewer).getByRole("button", { name: "Download" }));
  expect(downloads).toBe(1);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog")).toBeNull();
});

test("the image viewer omits Download when downloading is disabled", () => {
  const view = renderFields({
    downloadDisabled: true,
    filePreview: {
      attachment: pngAttachment,
      content: { kind: "image", status: "ready", url: "blob:png-preview" },
      kind: "image",
    },
  });

  fireEvent.click(view.getByRole("button", { name: "Open full screen" }));

  expect(
    within(view.getByRole("dialog")).queryByRole("button", {
      name: "Download",
    }),
  ).toBeNull();
});

test.each([
  ["audio", audioAttachment],
  ["video", videoAttachment],
] as const)("renders shared playback controls for %s", (kind, attachment) => {
  const url = `blob:${kind}-preview`;
  const view = renderFields({
    filePreview: {
      attachment,
      content: { kind, status: "ready", url },
      kind,
    },
  });

  const player = view.getByLabelText(attachment.name) as HTMLMediaElement;
  expect(player.tagName).toBe(kind.toUpperCase());
  expect(player.controls).toBe(true);
  expect(player.getAttribute("src")).toBe(url);
  // An audio player has no picture to grow, so it stays inline instead of
  // taking the pane's spare height the way an image or video preview does.
  const fillsPane = kind === "video";
  expect(
    view
      .getByLabelText("File preview")
      .classList.contains("file-document-preview--inline"),
  ).toBe(!fillsPane);
  expect(
    view.container.querySelector(".file-document-fields--fill") !== null,
  ).toBe(fillsPane);
});

test("shows PDF loading state without an open button", () => {
  const view = renderFields({
    pdfPreview: {
      attachment: pdfAttachment,
      bytes: null,
      error: null,
      loading: true,
      onOpenExternal: null,
      storageKey: "local-pdf",
    },
  });

  expect(view.getByLabelText("PDF preview")).toBeTruthy();
  expect(view.getByText("Loading PDF...")).toBeTruthy();
  expect(view.queryByRole("button", { name: "View PDF" })).toBeNull();
});

test("shows an inline PDF failure with a download option", () => {
  const view = renderFields({
    pdfPreview: {
      attachment: pdfAttachment,
      bytes: null,
      error: "Couldn't load this PDF. You can still download it.",
      loading: false,
      onOpenExternal: null,
      storageKey: "local-pdf",
    },
  });

  expect(
    view.getByText("Couldn't load this PDF. You can still download it."),
  ).toBeTruthy();
});

test("omits the media preview for non-media files", () => {
  const view = renderFields();

  expect(view.queryByLabelText("File preview")).toBeNull();
});
