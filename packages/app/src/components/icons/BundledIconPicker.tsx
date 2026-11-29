import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  MiniAppButton,
  MiniAppInput,
  MiniAppStatus,
} from "../mini-app/MiniAppLayout";
import { classNames } from "../shared/classNames";
import {
  getDisplayedBundledIconSlug,
  INITIAL_BUNDLED_ICON_PICKER_STATE,
  transitionBundledIconPicker,
} from "./bundledIconPickerMachine";
import {
  type BundledIconCatalogState,
  type BundledIconDescriptor,
  BundledIconGlyph,
  filterBundledIcons,
  formatBundledIconLabel,
  loadBundledIconCatalog,
  useBundledIconCatalog,
} from "./bundledIcons";
import "./BundledIconPicker.css";

const DEFAULT_COLUMNS = 4;
const DEFAULT_VIEWPORT_HEIGHT = 360;
const MIN_TILE_WIDTH = 92;
const GRID_GAP_PX = 6;
const TILE_HEIGHT_PX = 70;
const ROW_STRIDE_PX = TILE_HEIGHT_PX + GRID_GAP_PX;
const OVERSCAN_ROWS = 2;

export interface BundledIconPickerLabels {
  readonly avatarPrecedenceNotice?: string | undefined;
  readonly defaultBadge: string;
  readonly emptySearch: string;
  readonly formatIconCount: (
    filteredCount: number,
    totalCount: number,
  ) => string;
  readonly gridLabel: string;
  readonly loadCatalogFailure: string;
  readonly loadingCatalog: string;
  readonly readOnlyNotice: string;
  readonly resetAction: string;
  readonly retryAction: string;
  readonly savingStatus: string;
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly updateFailure: string;
}

export interface BundledIconPickerProps {
  readonly canEdit: boolean;
  readonly defaultSlug: string;
  readonly hasAvatar?: boolean | undefined;
  readonly hasStoredOverride?: boolean | undefined;
  readonly labels: BundledIconPickerLabels;
  readonly onSelectSlug: (slug: string) => Promise<boolean>;
  readonly selectedSlug: string;
  readonly subjectKey: string;
}

function computeColumnsForWidth(width: number): number {
  if (width <= 0) {
    return DEFAULT_COLUMNS;
  }
  return Math.max(
    2,
    Math.floor((width + GRID_GAP_PX) / (MIN_TILE_WIDTH + GRID_GAP_PX)),
  );
}

function useIconGridViewport(resetKey: string) {
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportSize, setViewportSize] = useState({
    columns: DEFAULT_COLUMNS,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });

  useEffect(() => {
    if (!viewportElement) {
      return;
    }

    const measure = () => {
      const nextColumns = computeColumnsForWidth(viewportElement.clientWidth);
      const nextHeight =
        viewportElement.clientHeight > 0
          ? viewportElement.clientHeight
          : DEFAULT_VIEWPORT_HEIGHT;
      setViewportSize((current) =>
        current.columns === nextColumns && current.height === nextHeight
          ? current
          : { columns: nextColumns, height: nextHeight },
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(viewportElement);
    return () => observer.disconnect();
  }, [viewportElement]);

  useEffect(() => {
    void resetKey;
    if (viewportElement) {
      viewportElement.scrollTop = 0;
    }
    setScrollTop(0);
  }, [resetKey, viewportElement]);

  const handleScroll = useCallback(() => {
    if (viewportElement) {
      setScrollTop(viewportElement.scrollTop);
    }
  }, [viewportElement]);

  return {
    columns: viewportSize.columns,
    handleScroll,
    scrollTop,
    setViewportElement,
    viewportHeight: viewportSize.height,
  };
}

function BundledIconCurrentSummary(props: {
  readonly canEdit: boolean;
  readonly defaultBadge: string;
  readonly descriptor: BundledIconDescriptor | null;
  readonly displayedSlug: string;
  readonly isDefault: boolean;
  readonly isSaving: boolean;
  readonly onReset: () => void;
  readonly resetAction: string;
}) {
  const { descriptor } = props;
  const label =
    descriptor?.label ?? formatBundledIconLabel(props.displayedSlug);
  return (
    <div className="bundled-icon-picker-current">
      <div className="bundled-icon-picker-current-identity">
        <span className="bundled-icon-picker-current-glyph">
          {descriptor ? (
            <BundledIconGlyph
              data-icon={descriptor.slug}
              icon={descriptor}
              size={24}
              weight="regular"
            />
          ) : null}
        </span>
        <div className="bundled-icon-picker-current-copy">
          <span className="bundled-icon-picker-current-name">{label}</span>
          {props.isDefault ? (
            <span className="bundled-icon-picker-current-meta">
              {props.defaultBadge}
            </span>
          ) : null}
        </div>
      </div>
      {props.canEdit ? (
        <MiniAppButton
          disabled={props.isDefault || props.isSaving}
          onClick={props.onReset}
          type="button"
        >
          {props.resetAction}
        </MiniAppButton>
      ) : null}
    </div>
  );
}

function BundledIconGrid(props: {
  readonly displayedSlug: string;
  readonly emptySearch: string;
  readonly gridLabel: string;
  readonly icons: ReadonlyArray<BundledIconDescriptor>;
  readonly isSaving: boolean;
  readonly onSelectSlug: (slug: string) => void;
  readonly resetKey: string;
}) {
  const viewport = useIconGridViewport(props.resetKey);
  const totalRows = Math.ceil(props.icons.length / viewport.columns);
  const visibleRowCount =
    Math.ceil(viewport.viewportHeight / ROW_STRIDE_PX) + OVERSCAN_ROWS * 2;
  const startRow = Math.max(
    0,
    Math.floor(viewport.scrollTop / ROW_STRIDE_PX) - OVERSCAN_ROWS,
  );
  const endRow = Math.min(totalRows, startRow + visibleRowCount);
  const visibleIcons = props.icons.slice(
    startRow * viewport.columns,
    endRow * viewport.columns,
  );
  const topSpacerHeight = startRow * ROW_STRIDE_PX;
  const bottomSpacerHeight = Math.max(0, (totalRows - endRow) * ROW_STRIDE_PX);

  if (props.icons.length === 0) {
    return <MiniAppStatus>{props.emptySearch}</MiniAppStatus>;
  }

  return (
    <div
      className="bundled-icon-picker-viewport"
      onScroll={viewport.handleScroll}
      ref={viewport.setViewportElement}
    >
      {topSpacerHeight > 0 ? (
        <div aria-hidden="true" style={{ height: `${topSpacerHeight}px` }} />
      ) : null}
      <fieldset
        aria-label={props.gridLabel}
        className="bundled-icon-picker-grid"
        style={{
          gridTemplateColumns: `repeat(${viewport.columns}, minmax(0, 1fr))`,
        }}
      >
        {visibleIcons.map((icon) => {
          const isSelected = icon.slug === props.displayedSlug;
          return (
            <button
              aria-label={icon.label}
              aria-pressed={isSelected}
              className={classNames(
                "bundled-icon-picker-tile",
                isSelected && "bundled-icon-picker-tile--selected",
              )}
              data-icon-slug={icon.slug}
              disabled={props.isSaving}
              key={icon.slug}
              onClick={() => props.onSelectSlug(icon.slug)}
              title={icon.label}
              type="button"
            >
              <BundledIconGlyph icon={icon} size={24} weight="regular" />
              <span className="bundled-icon-picker-tile-label">
                {icon.label}
              </span>
            </button>
          );
        })}
      </fieldset>
      {bottomSpacerHeight > 0 ? (
        <div aria-hidden="true" style={{ height: `${bottomSpacerHeight}px` }} />
      ) : null}
    </div>
  );
}

function BundledIconCatalogEditor(props: {
  readonly catalogState: BundledIconCatalogState;
  readonly displayedSlug: string;
  readonly isSaving: boolean;
  readonly labels: BundledIconPickerLabels;
  readonly onSelectSlug: (slug: string) => void;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly subjectKey: string;
}) {
  const { catalogState, labels, query, setQuery } = props;
  const allIcons =
    catalogState.status === "ready" ? catalogState.catalog.icons : [];
  const filteredIcons = useMemo(
    () => filterBundledIcons(allIcons, query),
    [allIcons, query],
  );

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape" && query.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  };

  if (catalogState.status === "error") {
    return (
      <>
        <MiniAppStatus role="alert" tone="error">
          {labels.loadCatalogFailure}
        </MiniAppStatus>
        <MiniAppButton
          onClick={() => void loadBundledIconCatalog().catch(() => undefined)}
          type="button"
        >
          {labels.retryAction}
        </MiniAppButton>
      </>
    );
  }
  if (catalogState.status !== "ready") {
    return <MiniAppStatus>{labels.loadingCatalog}</MiniAppStatus>;
  }

  return (
    <>
      <div className="bundled-icon-picker-toolbar">
        <MiniAppInput
          aria-label={labels.searchLabel}
          className="bundled-icon-picker-search"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={labels.searchPlaceholder}
          type="search"
          value={query}
        />
        <span className="bundled-icon-picker-count">
          {labels.formatIconCount(filteredIcons.length, allIcons.length)}
        </span>
      </div>
      <BundledIconGrid
        displayedSlug={props.displayedSlug}
        emptySearch={labels.emptySearch}
        gridLabel={labels.gridLabel}
        icons={filteredIcons}
        isSaving={props.isSaving}
        onSelectSlug={props.onSelectSlug}
        resetKey={`${props.subjectKey}:${query}`}
      />
    </>
  );
}

function useBundledIconPickerController(params: {
  readonly canEdit: boolean;
  readonly onSelectSlug: (slug: string) => Promise<boolean>;
  readonly selectedSlug: string;
  readonly subjectKey: string;
  readonly updateFailure: string;
}) {
  const { canEdit, onSelectSlug, selectedSlug, subjectKey, updateFailure } =
    params;
  const [query, setQuery] = useState("");
  const [state, dispatch] = useReducer(
    transitionBundledIconPicker,
    INITIAL_BUNDLED_ICON_PICKER_STATE,
  );
  const requestIdRef = useRef(0);
  const selectedSlugRef = useRef(selectedSlug);
  selectedSlugRef.current = selectedSlug;

  useEffect(() => {
    void subjectKey;
    requestIdRef.current += 1;
    setQuery("");
    dispatch({ type: "reset" });
  }, [subjectKey]);

  useEffect(() => {
    dispatch({ selectedSlug, type: "sync-prop" });
  }, [selectedSlug]);

  const displayedSlug = getDisplayedBundledIconSlug(state, selectedSlug);
  const commitSelection = useCallback(
    async (slug: string, force = false) => {
      if (!canEdit || (!force && slug === displayedSlug)) {
        return;
      }
      requestIdRef.current += 1;
      const requestId = requestIdRef.current;
      dispatch({
        baseSelectedSlug: selectedSlugRef.current,
        requestId,
        slug,
        type: "start",
      });
      try {
        const saved = await onSelectSlug(slug);
        if (saved) {
          dispatch({
            currentSelectedSlug: selectedSlugRef.current,
            requestId,
            type: "succeed",
          });
          return;
        }
        dispatch({ message: updateFailure, requestId, type: "fail" });
      } catch {
        dispatch({ message: updateFailure, requestId, type: "fail" });
      }
    },
    [canEdit, displayedSlug, onSelectSlug, updateFailure],
  );

  return { commitSelection, displayedSlug, query, setQuery, state };
}

export function BundledIconPicker(props: BundledIconPickerProps) {
  const {
    canEdit,
    defaultSlug,
    hasAvatar = false,
    hasStoredOverride = false,
    labels,
    onSelectSlug,
    selectedSlug,
    subjectKey,
  } = props;
  const catalogState = useBundledIconCatalog();
  const { commitSelection, displayedSlug, query, setQuery, state } =
    useBundledIconPickerController({
      canEdit,
      onSelectSlug,
      selectedSlug,
      subjectKey,
      updateFailure: labels.updateFailure,
    });
  const currentDescriptor =
    catalogState.status === "ready"
      ? (catalogState.catalog.bySlug.get(displayedSlug) ??
        catalogState.catalog.bySlug.get(defaultSlug) ??
        null)
      : null;
  const isSaving = state.status === "saving";
  const hasUnrecognizedStoredOverride =
    state.status === "idle" &&
    displayedSlug === defaultSlug &&
    hasStoredOverride;
  const isDefault =
    displayedSlug === defaultSlug && !hasUnrecognizedStoredOverride;

  return (
    <div className="bundled-icon-picker">
      <BundledIconCurrentSummary
        canEdit={canEdit}
        defaultBadge={labels.defaultBadge}
        descriptor={currentDescriptor}
        displayedSlug={displayedSlug}
        isDefault={isDefault}
        isSaving={isSaving}
        onReset={() =>
          void commitSelection(defaultSlug, hasUnrecognizedStoredOverride)
        }
        resetAction={labels.resetAction}
      />
      {hasAvatar && labels.avatarPrecedenceNotice ? (
        <MiniAppStatus>{labels.avatarPrecedenceNotice}</MiniAppStatus>
      ) : null}
      {!canEdit ? <MiniAppStatus>{labels.readOnlyNotice}</MiniAppStatus> : null}
      {state.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {state.message}
        </MiniAppStatus>
      ) : null}
      {isSaving ? <MiniAppStatus>{labels.savingStatus}</MiniAppStatus> : null}
      {canEdit ? (
        <BundledIconCatalogEditor
          catalogState={catalogState}
          displayedSlug={displayedSlug}
          isSaving={isSaving}
          labels={labels}
          onSelectSlug={(slug) => void commitSelection(slug)}
          query={query}
          setQuery={setQuery}
          subjectKey={subjectKey}
        />
      ) : null}
    </div>
  );
}
