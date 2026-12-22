import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { type RefObject, useId, useMemo, useState } from "react";
import {
  FolderIcon,
  SlidersHorizontalIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/controls/MiniAppButton";
import { MiniAppCheckbox } from "../../../components/mini-app/controls/MiniAppCheckbox";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { classNames } from "../../../components/shared/classNames";
import { ContainerSelect } from "../../shared/containers/ContainerSelect";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { DocumentIcon } from "../../shared/explorer-items/DocumentIcon";
import { SearchQueryInput } from "../../shared/search/SearchQueryInput";
import { getSearchResultCountLabel } from "../../shared/search/searchResultLabels";
import { getSearchFilterSummary, SEARCH_LABELS } from "../labels";

export const ALL_DOCUMENT_TYPES_FILTER = "all";
export const FOLDER_ITEM_TYPE_FILTER = "folder";

interface SearchFilterProps {
  readonly currentFolderName: string | null;
  readonly documentKindFilter: string;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly onChangeDocumentKindFilter: (value: string) => void;
  readonly onChangeIncludeSubfolders: (checked: boolean) => void;
  readonly onChangeIncludeTrash: (checked: boolean) => void;
  readonly onChangeScopeKind: (kind: "folder" | "global") => void;
  readonly onChangeSelectedFolderId: (containerId: string) => void;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
}

interface SearchToolbarProps extends SearchFilterProps {
  /** The phone layout: the filters wait behind a button beside the query. */
  readonly compact?: boolean | undefined;
  readonly hasQuery: boolean;
  readonly onChangeQuery: (value: string) => void;
  readonly onClearQuery?: (() => void) | undefined;
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly onSubmitQuery?: (() => void) | undefined;
  readonly query: string;
  readonly queryInputRef?: RefObject<HTMLInputElement | null> | undefined;
  readonly totalCount: number | null;
}

function SearchScopeOptionControls(props: {
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly onChangeIncludeSubfolders: (checked: boolean) => void;
  readonly onChangeIncludeTrash: (checked: boolean) => void;
  readonly onChangeSelectedFolderId: (containerId: string) => void;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
}) {
  const subfoldersId = useId();
  const trashId = useId();

  if (props.scopeKind === "folder") {
    return (
      <>
        <ContainerSelect
          ariaLabel={SEARCH_LABELS.folderPickerLabel}
          className="search-folder-select"
          disabled={props.folderOptions.length === 0}
          onChange={props.onChangeSelectedFolderId}
          options={props.folderOptions}
          placeholder={SEARCH_LABELS.folderPickerPlaceholder}
          portaled
          value={props.selectedFolderId ?? ""}
        />
        <label className="search-checkbox-label" htmlFor={subfoldersId}>
          <MiniAppCheckbox
            checked={props.includeSubfolders}
            id={subfoldersId}
            onChange={(event) =>
              props.onChangeIncludeSubfolders(event.target.checked)
            }
          />
          <span>{SEARCH_LABELS.includeSubfoldersLabel}</span>
        </label>
      </>
    );
  }

  return (
    <label className="search-checkbox-label" htmlFor={trashId}>
      <MiniAppCheckbox
        checked={props.includeTrash}
        id={trashId}
        onChange={(event) => props.onChangeIncludeTrash(event.target.checked)}
      />
      <span>{SEARCH_LABELS.includeTrashLabel}</span>
    </label>
  );
}

function useDocumentTypeOptions() {
  return useMemo(() => {
    const typeItems = [
      {
        icon: <FolderIcon className="mini-app-select-menu-icon" />,
        id: FOLDER_ITEM_TYPE_FILTER,
        label: SEARCH_LABELS.folderTypeLabel,
      },
      ...APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.map((definition) => ({
        icon: (
          <DocumentIcon
            className="mini-app-select-menu-icon"
            documentKind={definition.kind}
          />
        ),
        id: definition.kind,
        label: definition.createLabel,
      })),
    ];
    typeItems.sort((left, right) =>
      left.label.localeCompare(right.label, undefined, { sensitivity: "base" }),
    );
    return [
      {
        id: ALL_DOCUMENT_TYPES_FILTER,
        label: SEARCH_LABELS.allDocumentTypesOption,
      },
      ...typeItems,
    ];
  }, []);
}

function SearchFilterControls(
  props: SearchFilterProps & {
    readonly documentTypeOptions: ReturnType<typeof useDocumentTypeOptions>;
  },
) {
  const currentFolderButtonLabel = props.currentFolderName
    ? `${SEARCH_LABELS.currentFolderScope} (${props.currentFolderName})`
    : SEARCH_LABELS.currentFolderScope;

  return (
    <>
      <fieldset
        aria-label={SEARCH_LABELS.scopeGroupLabel}
        className="search-scope-group"
      >
        <MiniAppButton
          aria-pressed={props.scopeKind === "global"}
          onClick={() => props.onChangeScopeKind("global")}
          variant={props.scopeKind === "global" ? "default" : "ghost"}
        >
          {SEARCH_LABELS.globalScope}
        </MiniAppButton>
        <MiniAppButton
          aria-pressed={props.scopeKind === "folder"}
          disabled={props.folderOptions.length === 0}
          onClick={() => props.onChangeScopeKind("folder")}
          variant={props.scopeKind === "folder" ? "default" : "ghost"}
        >
          {currentFolderButtonLabel}
        </MiniAppButton>
      </fieldset>

      <SearchScopeOptionControls
        folderOptions={props.folderOptions}
        includeSubfolders={props.includeSubfolders}
        includeTrash={props.includeTrash}
        onChangeIncludeSubfolders={props.onChangeIncludeSubfolders}
        onChangeIncludeTrash={props.onChangeIncludeTrash}
        onChangeSelectedFolderId={props.onChangeSelectedFolderId}
        scopeKind={props.scopeKind}
        selectedFolderId={props.selectedFolderId}
      />

      <MiniAppSelectMenu
        ariaLabel={SEARCH_LABELS.documentTypeFilterLabel}
        className="search-type-select"
        onChange={props.onChangeDocumentKindFilter}
        options={props.documentTypeOptions}
        portaled
        value={props.documentKindFilter}
      />
    </>
  );
}

/** What the hidden filters are set to, or nothing at their defaults. */
function SearchFilterSummary(
  props: Pick<
    SearchFilterProps,
    | "currentFolderName"
    | "documentKindFilter"
    | "includeSubfolders"
    | "includeTrash"
    | "scopeKind"
  > & {
    readonly documentTypeOptions: ReturnType<typeof useDocumentTypeOptions>;
  },
) {
  const { documentKindFilter } = props;
  const documentTypeLabel =
    documentKindFilter === ALL_DOCUMENT_TYPES_FILTER
      ? null
      : (props.documentTypeOptions.find(({ id }) => id === documentKindFilter)
          ?.label ?? null);
  const summary = getSearchFilterSummary({
    documentTypeLabel,
    folderName: props.currentFolderName,
    includeSubfolders: props.includeSubfolders,
    includeTrash: props.includeTrash,
    scopeKind: props.scopeKind,
  });
  return summary === null ? null : (
    <p className="search-filter-summary" title={summary}>
      {summary}
    </p>
  );
}

export function SearchToolbar(props: SearchToolbarProps) {
  const { compact = false } = props;
  const documentTypeOptions = useDocumentTypeOptions();
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const filtersId = useId();
  const showFilters = !compact || filtersExpanded;

  return (
    <div
      className={classNames(
        "search-toolbar",
        compact && "search-toolbar--compact",
      )}
    >
      <div className="search-query-row">
        <SearchQueryInput
          ariaLabel={SEARCH_LABELS.queryInputLabel}
          autoFocus
          canClear={props.hasQuery}
          inputRef={props.queryInputRef}
          onChangeQuery={props.onChangeQuery}
          onClear={props.onClearQuery}
          onFocusResults={props.onFocusResults}
          onSubmit={props.onSubmitQuery}
          placeholder={SEARCH_LABELS.queryInputPlaceholder}
          query={props.query}
        />
        {compact ? (
          <MiniAppButton
            aria-controls={showFilters ? filtersId : undefined}
            aria-expanded={filtersExpanded}
            aria-label={SEARCH_LABELS.filtersButtonLabel}
            className="mini-app-icon-button search-filters-button"
            onClick={() => setFiltersExpanded((expanded) => !expanded)}
            title={SEARCH_LABELS.filtersButtonLabel}
          >
            <SlidersHorizontalIcon aria-hidden focusable="false" size={16} />
          </MiniAppButton>
        ) : null}
      </div>
      {showFilters ? (
        <div className="search-controls-row" id={filtersId}>
          <SearchFilterControls
            currentFolderName={props.currentFolderName}
            documentKindFilter={props.documentKindFilter}
            documentTypeOptions={documentTypeOptions}
            folderOptions={props.folderOptions}
            includeSubfolders={props.includeSubfolders}
            includeTrash={props.includeTrash}
            onChangeDocumentKindFilter={props.onChangeDocumentKindFilter}
            onChangeIncludeSubfolders={props.onChangeIncludeSubfolders}
            onChangeIncludeTrash={props.onChangeIncludeTrash}
            onChangeScopeKind={props.onChangeScopeKind}
            onChangeSelectedFolderId={props.onChangeSelectedFolderId}
            scopeKind={props.scopeKind}
            selectedFolderId={props.selectedFolderId}
          />
          {!compact && props.hasQuery && props.totalCount !== null ? (
            <span className="search-result-count">
              {getSearchResultCountLabel(props.totalCount)}
            </span>
          ) : null}
        </div>
      ) : (
        <SearchFilterSummary
          currentFolderName={props.currentFolderName}
          documentKindFilter={props.documentKindFilter}
          documentTypeOptions={documentTypeOptions}
          includeSubfolders={props.includeSubfolders}
          includeTrash={props.includeTrash}
          scopeKind={props.scopeKind}
        />
      )}
    </div>
  );
}
