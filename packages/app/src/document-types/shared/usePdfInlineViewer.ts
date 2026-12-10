import {
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
  PasswordResponses,
  version,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  EventBus,
  PDFFindController,
  PDFLinkService,
  PDFViewer,
} from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  type PdfFindEventBus,
  type PdfFindMatchesUpdate,
  parsePdfFindMatchesUpdate,
} from "./pdfFindBridge";

interface PasswordPrompt {
  cancel: () => void;
  incorrect: boolean;
  submit: (password: string) => void;
}

export function usePdfInlineViewer(
  bytes: Uint8Array<ArrayBuffer>,
  options: {
    readonly onFindMatchesUpdate?:
      | ((update: PdfFindMatchesUpdate) => void)
      | undefined;
  } = {},
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PDFViewer | null>(null);
  const eventBusRef = useRef<PdfFindEventBus | null>(null);
  const onFindMatchesUpdateRef = useRef(options.onFindMatchesUpdate);
  onFindMatchesUpdateRef.current = options.onFindMatchesUpdate;
  const fitWidthRef = useRef(true);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPrompt | null>(
    null,
  );

  useEffect(() => {
    const container = containerRef.current;
    const pages = pagesRef.current;
    if (!container || !pages) return;
    setError(null);
    setPageNumber(1);
    setPageCount(0);
    setPassword("");
    setPasswordPrompt(null);
    fitWidthRef.current = true;
    return startPdfViewer({
      bytes,
      container,
      eventBusRef,
      fitWidthRef,
      onFindMatchesUpdateRef,
      pages,
      setError,
      setPageCount,
      setPageNumber,
      setPassword,
      setPasswordPrompt,
      viewerRef,
    });
  }, [bytes]);

  const zoom = (factor: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    fitWidthRef.current = false;
    viewer.currentScale = Math.min(
      3,
      Math.max(0.5, viewer.currentScale * factor),
    );
  };
  const fitWidth = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    fitWidthRef.current = true;
    viewer.currentScaleValue = "page-width";
  };
  return {
    containerRef,
    error,
    eventBusRef,
    fitWidth,
    pageCount,
    pageNumber,
    pagesRef,
    password,
    passwordPrompt,
    setPassword,
    zoom,
  };
}

interface ViewerSetup {
  bytes: Uint8Array<ArrayBuffer>;
  container: HTMLDivElement;
  eventBusRef: RefObject<PdfFindEventBus | null>;
  fitWidthRef: { current: boolean };
  onFindMatchesUpdateRef: RefObject<
    ((update: PdfFindMatchesUpdate) => void) | undefined
  >;
  pages: HTMLDivElement;
  setError: (value: string | null) => void;
  setPageCount: (value: number) => void;
  setPageNumber: (value: number) => void;
  setPassword: (value: string) => void;
  setPasswordPrompt: (value: PasswordPrompt | null) => void;
  viewerRef: { current: PDFViewer | null };
}

function attachPdfViewerListeners(params: {
  readonly container: HTMLDivElement;
  readonly eventBus: EventBus;
  readonly fitWidthRef: { current: boolean };
  readonly isActive: () => boolean;
  readonly onFindMatchesUpdateRef: ViewerSetup["onFindMatchesUpdateRef"];
  readonly setPageNumber: (value: number) => void;
  readonly viewer: PDFViewer;
}): () => void {
  const {
    container,
    eventBus,
    fitWidthRef,
    isActive,
    onFindMatchesUpdateRef,
    setPageNumber,
    viewer,
  } = params;

  const handlePagesInit = () => {
    if (isActive()) viewer.currentScaleValue = "page-width";
  };
  const handlePageChanging = (event: { pageNumber: number }) => {
    if (isActive()) setPageNumber(event.pageNumber);
  };
  const handleFindUpdate = (event: unknown) => {
    if (!isActive()) return;
    const parsed = parsePdfFindMatchesUpdate(event);
    if (parsed) {
      onFindMatchesUpdateRef.current?.(parsed);
    }
  };
  eventBus.on("pagesinit", handlePagesInit);
  eventBus.on("pagechanging", handlePageChanging);
  eventBus.on("updatefindmatchescount", handleFindUpdate);
  eventBus.on("updatefindcontrolstate", handleFindUpdate);

  const resizeObserver = new ResizeObserver(() => {
    if (isActive() && fitWidthRef.current && viewer.pdfDocument) {
      viewer.currentScaleValue = "page-width";
    }
  });
  resizeObserver.observe(container);

  return () => {
    resizeObserver.disconnect();
    eventBus.off("pagesinit", handlePagesInit);
    eventBus.off("pagechanging", handlePageChanging);
    eventBus.off("updatefindmatchescount", handleFindUpdate);
    eventBus.off("updatefindcontrolstate", handleFindUpdate);
  };
}

function createPdfViewerRuntime(setup: ViewerSetup) {
  const assetBase = new URL(`/pdfjs/${version}/`, window.location.href);
  GlobalWorkerOptions.workerSrc = new URL("pdf.worker.js", assetBase).href;
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  const findController = new PDFFindController({ eventBus, linkService });
  const viewer = new PDFViewer({
    // Downloads export original BlobStore bytes, so forms are read-only here.
    annotationMode: AnnotationMode.ENABLE,
    container: setup.container,
    eventBus,
    findController,
    linkService,
    viewer: setup.pages,
  });
  setup.viewerRef.current = viewer;
  setup.eventBusRef.current = {
    dispatch: (eventName, data) => eventBus.dispatch(eventName, data),
    off: (eventName, listener) => eventBus.off(eventName, listener),
    on: (eventName, listener) => eventBus.on(eventName, listener),
  };
  linkService.setViewer(viewer);
  return { assetBase, eventBus, findController, linkService, viewer };
}

function startPdfViewer(setup: ViewerSetup) {
  let active = true;
  const { assetBase, eventBus, findController, linkService, viewer } =
    createPdfViewerRuntime(setup);
  const detachListeners = attachPdfViewerListeners({
    container: setup.container,
    eventBus,
    fitWidthRef: setup.fitWidthRef,
    isActive: () => active,
    onFindMatchesUpdateRef: setup.onFindMatchesUpdateRef,
    setPageNumber: setup.setPageNumber,
    viewer,
  });

  // PDF.js transfers its input buffer; preserve the BlobStore copy.
  const task = getDocument({
    cMapPacked: true,
    cMapUrl: new URL("cmaps/", assetBase).href,
    data: setup.bytes.slice(),
    standardFontDataUrl: new URL("standard_fonts/", assetBase).href,
    wasmUrl: new URL("wasm/", assetBase).href,
  });
  task.onPassword = (submit: (value: string) => void, reason: number) => {
    if (!active) return;
    setup.setPassword("");
    setup.setPasswordPrompt({
      cancel: () => {
        active = false;
        setup.setPasswordPrompt(null);
        setup.setError("PDF preview cancelled.");
        void task.destroy();
      },
      incorrect: reason === PasswordResponses.INCORRECT_PASSWORD,
      submit,
    });
  };
  void task.promise
    .then((document) => {
      if (!active) return;
      setup.setPasswordPrompt(null);
      setup.setPageCount(document.numPages);
      viewer.setDocument(document);
      linkService.setDocument(document);
      findController.setDocument(document);
    })
    .catch(() => {
      if (active) {
        setup.setError("Couldn't display this PDF. You can still download it.");
      }
    });
  return () => {
    active = false;
    setup.viewerRef.current = null;
    setup.eventBusRef.current = null;
    detachListeners();
    viewer.cleanup();
    // PDF.js accepts null to detach a document; its declaration omits it.
    Reflect.apply(viewer.setDocument, viewer, [null]);
    Reflect.apply(findController.setDocument, findController, [null]);
    linkService.setDocument(null);
    void task.destroy();
  };
}
