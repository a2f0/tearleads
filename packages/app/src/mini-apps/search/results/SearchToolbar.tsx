import {
  type KeyboardEvent,
  type RefObject,
  useId,
  useMemo,
  useRef,
} from "react";
import {
  MagnifyingGlassIcon,
  XIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/controls/MiniAppButton";
import { MiniAppCheckbox } from "../../../components/mini-app/controls/MiniAppCheckbox";
import { MiniAppInput } from "../../../components/mini-app/controls/MiniAppFormControls";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "../../../document-types/projectors";
import { ContainerSelect } from "../../shared/containers/ContainerSelect";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { DocumentIcon } from "../../shared/explorer-items/DocumentIcon";
import { getSearchResultCountLabel, SEARCH_LABELS } from "../labels";

export const ALL_DOCUMENT_TYPES_FILTER = "all";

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
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly query: string;
  readonly queryInputRef?: RefObject<HTMLInputElement | null> | undefined;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
  readonly totalCount: number | null;
}

function SearchQueryInput(props: {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onChangeQuery: (value: string) => void;
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly query: string;
}) {
  const { inputRef } = props;

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.key === "ArrowDown" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      if (props.onFocusResults?.()) {
        event.preventDefault();
      }
      return;
    }

    if (event.key === "Escape" && props.query.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      props.onChangeQuery("");
    }
  }

  return (
    <div className="search-query-row">
      <div className="search-query-input-wrap">
        <MagnifyingGlassIcon
          aria-hidden="true"
          className="search-query-icon"
          focusable="false"
          size={16}
        />
        <MiniAppInput
          aria-label={SEARCH_LABELS.queryInputLabel}
          autoFocus
          className="search-query-input"
          onChange={(event) => props.onChangeQuery(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={SEARCH_LABELS.queryInputPlaceholder}
          ref={inputRef}
          type="search"
          value={props.query}
        />
        {props.query.length > 0 ? (
          <button
            aria-label={SEARCH_LABELS.clearQueryAction}
            className="search-query-clear"
            onClick={() => {
              props.onChangeQuery("");
              inputRef.current?.focus();
            }}
            title={SEARCH_LABELS.clearQueryAction}
            type="button"
          >
            <XIcon aria-hidden="true" focusable="false" size={14} />
          </button>
        ) : null}
      </div>
    </div>
  );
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
  const ownQueryInputRef = useRef<HTMLInputElement>(null);
  const documentTypeOptions = useMemo(() => {
    const typeItems = APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.map(
      (definition) => ({
        icon: (
          <DocumentIcon
            className="mini-app-select-menu-icon"
            documentKind={definition.kind}
          />
        ),
        id: definition.kind,
        label: definition.createLabel,
      }),
    );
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
      <SearchQueryInput
        inputRef={props.queryInputRef ?? ownQueryInputRef}
        onChangeQuery={props.onChangeQuery}
        onFocusResults={props.onFocusResults}
        query={props.query}
      />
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
