import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { type RefObject, useId, useMemo } from "react";
import { FolderIcon } from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/controls/MiniAppButton";
import { MiniAppCheckbox } from "../../../components/mini-app/controls/MiniAppCheckbox";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { ContainerSelect } from "../../shared/containers/ContainerSelect";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { DocumentIcon } from "../../shared/explorer-items/DocumentIcon";
import { SearchQueryInput } from "../../shared/search/SearchQueryInput";
import { getSearchResultCountLabel } from "../../shared/search/searchResultLabels";
import { SEARCH_LABELS } from "../labels";

export const ALL_DOCUMENT_TYPES_FILTER = "all";
export const FOLDER_ITEM_TYPE_FILTER = "folder";

interface SearchToolbarProps {
  readonly currentFolderName: string | null;
  readonly documentKindFilter: string;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly hasQuery: boolean;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly onChangeDocumentKindFilter: (value: string) => void;
  readonly onChangeIncludeSubfolders: (checked: boolean) => void;
  readonly onChangeIncludeTrash: (checked: boolean) => void;
  readonly onChangeQuery: (value: string) => void;
  readonly onChangeScopeKind: (kind: "folder" | "global") => void;
  readonly onChangeSelectedFolderId: (containerId: string) => void;
  readonly onClearQuery?: (() => void) | undefined;
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly onSubmitQuery?: (() => void) | undefined;
  readonly query: string;
  readonly queryInputRef?: RefObject<HTMLInputElement | null> | undefined;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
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

export function SearchToolbar(props: SearchToolbarProps) {
  const documentTypeOptions = useMemo(() => {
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

  const currentFolderButtonLabel = props.currentFolderName
    ? `${SEARCH_LABELS.currentFolderScope} (${props.currentFolderName})`
    : SEARCH_LABELS.currentFolderScope;

  return (
    <div className="search-toolbar">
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
      </div>
      <div className="search-controls-row">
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
          options={documentTypeOptions}
          portaled
          value={props.documentKindFilter}
        />

        {props.hasQuery && props.totalCount !== null ? (
          <span className="search-result-count">
            {getSearchResultCountLabel(props.totalCount)}
          </span>
        ) : null}
      </div>
    </div>
  );
}
