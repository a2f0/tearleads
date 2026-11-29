import { formatIconId, parseIconId } from "@tearleads/validators/iconId";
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
  getDisplayedBundledIcon,
  type IconSelection,
  INITIAL_BUNDLED_ICON_PICKER_STATE,
  transitionBundledIconPicker,
} from "./bundledIconPickerMachine";
import {
  filterIconCatalog,
  formatIconLabel,
  type IconCatalogState,
  loadIconCatalog,
  useIconCatalog,
} from "./iconCatalog";
import type { ThemedIcon } from "./iconGlyph";
import type { IconCatalogEntry, IconPack } from "./iconPack";
import { useActiveIconPack } from "./iconPackContext";
import { getStoredIconComponent, themeIconId } from "./storedIcon";
import "./BundledIconPicker.css";
import { GRID_GAP_PX, useIconGridViewport } from "./useIconGridViewport";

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
  /** The themed glyph the subject shows while no icon is stored. */
  readonly defaultIcon: ThemedIcon;
  readonly hasAvatar?: boolean | undefined;
  readonly labels: BundledIconPickerLabels;
  /** Stores a picked icon id, or null to return to the default. */
  readonly onSelectIcon: (icon: IconSelection) => Promise<boolean>;
  /** The stored icon id, normalized; null while the default shows. */
  readonly selectedIcon: IconSelection;
  readonly subjectKey: string;
}

// The picked icon's catalog label when its pack's catalog is loaded, or its
// name spelled out ("rocket-launch" -> "Rocket Launch").
function describeIcon(
  icon: string,
  pack: IconPack,
  catalogState: IconCatalogState,
): string {
  const parsed = parseIconId(icon);
  if (!parsed) {
    return icon;
  }
  const entry =
    parsed.namespace === pack.id && catalogState.status === "ready"
      ? catalogState.catalog.byName.get(parsed.name)
      : undefined;
  return entry?.label ?? formatIconLabel(parsed.name);
}

function BundledIconCurrentSummary(props: {
  readonly canEdit: boolean;
  readonly catalogState: IconCatalogState;
  readonly defaultBadge: string;
  readonly defaultIcon: ThemedIcon;
  readonly displayedIcon: IconSelection;
  readonly isSaving: boolean;
  readonly onReset: () => void;
  readonly pack: IconPack;
  readonly resetAction: string;
}) {
  const { defaultIcon, displayedIcon } = props;
  const isDefault = displayedIcon === null;
  const Glyph =
    getStoredIconComponent(displayedIcon, defaultIcon) ?? defaultIcon;
  const label = isDefault
    ? formatIconLabel(defaultIcon.iconName)
    : describeIcon(displayedIcon, props.pack, props.catalogState);
  return (
    <div className="bundled-icon-picker-current">
      <div className="bundled-icon-picker-current-identity">
        <span className="bundled-icon-picker-current-glyph">
          <Glyph
            data-icon={displayedIcon ?? themeIconId(defaultIcon.iconName)}
            size={24}
            weight="regular"
          />
        </span>
        <div className="bundled-icon-picker-current-copy">
          <span className="bundled-icon-picker-current-name">{label}</span>
          {isDefault ? (
            <span className="bundled-icon-picker-current-meta">
              {props.defaultBadge}
            </span>
          ) : null}
        </div>
      </div>
      {props.canEdit ? (
        <MiniAppButton
          disabled={isDefault || props.isSaving}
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
  readonly displayedIcon: IconSelection;
  readonly emptySearch: string;
  readonly gridLabel: string;
  readonly icons: readonly IconCatalogEntry[];
  readonly isSaving: boolean;
  readonly onSelectIcon: (icon: string) => void;
  readonly pack: IconPack;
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
          const iconId = formatIconId(props.pack.id, icon.name);
          const isSelected = iconId === props.displayedIcon;
          return (
            <button
              aria-label={icon.label}
              aria-pressed={isSelected}
              className={classNames(
                "bundled-icon-picker-tile",
                isSelected && "bundled-icon-picker-tile--selected",
              )}
              data-icon-id={iconId}
              disabled={props.isSaving}
              key={iconId}
              onClick={() => props.onSelectIcon(iconId)}
              title={icon.label}
              type="button"
            >
              <icon.Glyph size={24} weight="regular" />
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
  readonly catalogState: IconCatalogState;
  readonly displayedIcon: IconSelection;
  readonly isSaving: boolean;
  readonly labels: BundledIconPickerLabels;
  readonly onSelectIcon: (icon: string) => void;
  readonly pack: IconPack;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly subjectKey: string;
}) {
  const { catalogState, labels, pack, query, setQuery } = props;
  const allIcons =
    catalogState.status === "ready" ? catalogState.catalog.icons : [];
  const filteredIcons = useMemo(
    () => filterIconCatalog(allIcons, query),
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
          onClick={() => void loadIconCatalog(pack).catch(() => undefined)}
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
        displayedIcon={props.displayedIcon}
        emptySearch={labels.emptySearch}
        gridLabel={labels.gridLabel}
        icons={filteredIcons}
        isSaving={props.isSaving}
        onSelectIcon={props.onSelectIcon}
        pack={pack}
        resetKey={`${props.subjectKey}:${pack.id}:${query}`}
      />
    </>
  );
}

function useBundledIconPickerController(params: {
  readonly canEdit: boolean;
  readonly onSelectIcon: (icon: IconSelection) => Promise<boolean>;
  readonly selectedIcon: IconSelection;
  readonly subjectKey: string;
  readonly updateFailure: string;
}) {
  const { canEdit, onSelectIcon, selectedIcon, subjectKey, updateFailure } =
    params;
  const [query, setQuery] = useState("");
  const [state, dispatch] = useReducer(
    transitionBundledIconPicker,
    INITIAL_BUNDLED_ICON_PICKER_STATE,
  );
  const requestIdRef = useRef(0);
  const selectedIconRef = useRef(selectedIcon);
  selectedIconRef.current = selectedIcon;

  useEffect(() => {
    void subjectKey;
    requestIdRef.current += 1;
    setQuery("");
    dispatch({ type: "reset" });
  }, [subjectKey]);

  useEffect(() => {
    dispatch({ selectedIcon, type: "sync-prop" });
  }, [selectedIcon]);

  const displayedIcon = getDisplayedBundledIcon(state, selectedIcon);
  const commitSelection = useCallback(
    async (icon: IconSelection) => {
      if (!canEdit || icon === displayedIcon) {
        return;
      }
      requestIdRef.current += 1;
      const requestId = requestIdRef.current;
      dispatch({
        baseSelectedIcon: selectedIconRef.current,
        icon,
        requestId,
        type: "start",
      });
      try {
        const saved = await onSelectIcon(icon);
        if (saved) {
          dispatch({
            currentSelectedIcon: selectedIconRef.current,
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
    [canEdit, displayedIcon, onSelectIcon, updateFailure],
  );

  return { commitSelection, displayedIcon, query, setQuery, state };
}

/**
 * Picks a subject's icon from the active pack's catalog. The picked icon is
 * stored as a `<pack>:<name>` id, so it keeps drawing from its pack after the
 * user switches icon packs; Reset stores nothing, returning the subject to
 * its themed default.
 */
export function BundledIconPicker(props: BundledIconPickerProps) {
  const {
    canEdit,
    defaultIcon,
    hasAvatar = false,
    labels,
    onSelectIcon,
    selectedIcon,
    subjectKey,
  } = props;
  const pack = useActiveIconPack();
  const catalogState = useIconCatalog(pack);
  const { commitSelection, displayedIcon, query, setQuery, state } =
    useBundledIconPickerController({
      canEdit,
      onSelectIcon,
      selectedIcon,
      subjectKey,
      updateFailure: labels.updateFailure,
    });
  const isSaving = state.status === "saving";

  return (
    <div className="bundled-icon-picker">
      <BundledIconCurrentSummary
        canEdit={canEdit}
        catalogState={catalogState}
        defaultBadge={labels.defaultBadge}
        defaultIcon={defaultIcon}
        displayedIcon={displayedIcon}
        isSaving={isSaving}
        onReset={() => void commitSelection(null)}
        pack={pack}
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
          displayedIcon={displayedIcon}
          isSaving={isSaving}
          labels={labels}
          onSelectIcon={(icon) => void commitSelection(icon)}
          pack={pack}
          query={query}
          setQuery={setQuery}
          subjectKey={subjectKey}
        />
      ) : null}
    </div>
  );
}
