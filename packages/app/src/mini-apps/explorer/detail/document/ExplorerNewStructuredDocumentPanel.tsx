import type { ContainerNode, StoredDocumentKind } from "@tearleads/client-sdk";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useKeyboardGridNavigation } from "../../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import {
  MiniAppButton,
  MiniAppField,
  MiniAppHeader,
  MiniAppHeaderCopy,
  MiniAppInput,
  MiniAppPanel,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { CREATABLE_DOCUMENT_TYPE_DEFINITIONS } from "../../../../document-types/registry";
import { focusSearchQueryInput } from "../../../shared/search/focusSearchQueryInput";
import type { OpenInlineDocument } from "../../hooks/useInlineDocumentAction";
import { EXPLORER_LABELS } from "../../labels";
import { canWriteContainerNode } from "../../model/containerRules";
import type { ExplorerRoute } from "../../routes";
import {
  type ExplorerFolderState,
  ExplorerFolderStatus,
} from "../../shared/ExplorerFolderStatus";

interface Props {
  onCreateDocument: (documentKind: StoredDocumentKind) => void;
  selectedNode: ContainerNode;
}

function getDocumentTypeKey(
  definition: (typeof CREATABLE_DOCUMENT_TYPE_DEFINITIONS)[number],
): string {
  return definition.kind;
}

function countFirstRowTiles(items: HTMLElement[]): number {
  const firstRect = items[0]?.getBoundingClientRect();
  if (!firstRect || firstRect.height <= 0) {
    return 0;
  }
  let columns = 0;
  for (const item of items) {
    if (Math.abs(item.getBoundingClientRect().top - firstRect.top) >= 2) {
      break;
    }
    columns += 1;
  }
  return columns;
}

function measureGridColumns(grid: HTMLDivElement | null): number {
  if (!grid) {
    return 1;
  }
  const items = Array.from(
    grid.querySelectorAll<HTMLElement>("[data-keyboard-item-key]"),
  );
  const measured = countFirstRowTiles(items);
  if (measured >= 1) {
    return measured;
  }
  const template = getComputedStyle(grid).gridTemplateColumns.trim();
  if (template && !/[()]/.test(template)) {
    return Math.max(1, template.split(/\s+/).filter(Boolean).length);
  }
  return 1;
}

function handleDocumentTypeSearchKeyDown(params: {
  event: ReactKeyboardEvent<HTMLInputElement>;
  focusFirstTile: () => void;
  hasMatches: boolean;
  onClearQuery: () => void;
  query: string;
}): void {
  const { event, focusFirstTile, hasMatches, onClearQuery, query } = params;
  if (
    !event.defaultPrevented &&
    event.key === "ArrowDown" &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    hasMatches
  ) {
    event.preventDefault();
    focusFirstTile();
    return;
  }
  if (event.key === "Escape" && query.length > 0) {
    event.preventDefault();
    event.stopPropagation();
    onClearQuery();
  }
}

function useMeasuredGridColumns(
  gridNode: HTMLDivElement | null,
  matchCount: number,
): number {
  const [columns, setColumns] = useState(1);

  useEffect(() => {
    if (!gridNode) {
      return;
    }
    const update = () => setColumns(measureGridColumns(gridNode));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(gridNode);
    return () => observer.disconnect();
  }, [gridNode]);

  useEffect(() => {
    if (!gridNode || matchCount === 0) {
      return;
    }
    setColumns(measureGridColumns(gridNode));
  }, [gridNode, matchCount]);

  return columns;
}

export function ExplorerNewStructuredDocumentPanel(params: Props) {
  const { onCreateDocument, selectedNode } = params;
  const [query, setQuery] = useState("");
  const [gridNode, setGridNode] = useState<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const documentTypes = normalizedQuery
    ? CREATABLE_DOCUMENT_TYPE_DEFINITIONS.filter((definition) =>
        definition.createLabel.toLowerCase().includes(normalizedQuery),
      )
    : CREATABLE_DOCUMENT_TYPE_DEFINITIONS;
  const columns = useMeasuredGridColumns(gridNode, documentTypes.length);

  const focusSearch = useCallback(
    () => focusSearchQueryInput(searchInputRef.current),
    [],
  );
  const keyboard = useKeyboardGridNavigation({
    columns,
    getItemKey: getDocumentTypeKey,
    items: documentTypes,
    onExitTop: focusSearch,
    primary: true,
    resetKey: normalizedQuery,
  });

  // Focus in a layout effect so opening from a context menu moves focus onto
  // the search input before the closing menu's passive cleanup restores it to
  // the triggering control.
  useLayoutEffect(() => {
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleGridRef = useCallback(
    (node: HTMLDivElement | null) => {
      setGridNode(node);
      keyboard.setContainerNode(node);
    },
    [keyboard.setContainerNode],
  );

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--new-structured-document"
      scroll
    >
      <MiniAppHeader>
        <MiniAppHeaderCopy>
          <strong>{EXPLORER_LABELS.newStructuredDocumentAction}</strong>
          <span>{selectedNode.name}</span>
        </MiniAppHeaderCopy>
      </MiniAppHeader>
      <MiniAppSection
        aria-label={EXPLORER_LABELS.newStructuredDocumentRouteLabel}
        className="explorer-document-type-section"
      >
        <MiniAppSectionHeading>
          {EXPLORER_LABELS.newStructuredDocumentDocumentTypeHeading}
        </MiniAppSectionHeading>
        <MiniAppField>
          <span>{EXPLORER_LABELS.newStructuredDocumentSearchLabel}</span>
          <MiniAppInput
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) =>
              handleDocumentTypeSearchKeyDown({
                event,
                focusFirstTile: () => keyboard.focusIndex(0),
                hasMatches: documentTypes.length > 0,
                onClearQuery: () => setQuery(""),
                query,
              })
            }
          />
        </MiniAppField>
        <MiniAppStatus
          role="status"
          className={
            documentTypes.length > 0
              ? "mini-app-status-announcement"
              : undefined
          }
        >
          {documentTypes.length === 0
            ? EXPLORER_LABELS.newStructuredDocumentNoMatches
            : ""}
        </MiniAppStatus>
        <div
          {...keyboard.containerProps}
          className="explorer-document-type-grid"
          ref={handleGridRef}
        >
          {documentTypes.map((definition, index) => {
            const DocumentTypeIcon = definition.createIcon;
            return (
              <MiniAppButton
                {...keyboard.getItemProps({
                  index,
                  key: definition.kind,
                  onActivate: () => onCreateDocument(definition.kind),
                })}
                block
                className="explorer-document-type-button"
                key={definition.kind}
                onClick={() => onCreateDocument(definition.kind)}
              >
                <DocumentTypeIcon aria-hidden size={32} />
                <span className="explorer-document-type-label">
                  {definition.createLabel}
                </span>
              </MiniAppButton>
            );
          })}
        </div>
      </MiniAppSection>
    </MiniAppPanel>
  );
}

type ExplorerNewStructuredDocumentRouteState = Extract<
  ExplorerRoute,
  { view: "new-structured-document" }
>;

export function ExplorerNewStructuredDocumentRoutePanel(params: {
  nodes: ReadonlyArray<ContainerNode>;
  openInlineDocument: OpenInlineDocument;
  folderState: ExplorerFolderState;
  route: ExplorerNewStructuredDocumentRouteState;
}) {
  const { nodes, openInlineDocument, folderState, route } = params;
  const creationNode = nodes.find((node) => node.id === route.containerId);

  if (!creationNode || !canWriteContainerNode(creationNode)) {
    return <ExplorerFolderStatus state={folderState} />;
  }

  return (
    <ExplorerNewStructuredDocumentPanel
      key={creationNode.id}
      // Creation replaces the picker route. Do not add an intermediate
      // selection-route history entry for Back to land on.
      onCreateDocument={(documentKind) =>
        openInlineDocument(route.containerId, documentKind)
      }
      selectedNode={creationNode}
    />
  );
}
