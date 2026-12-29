import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  BundledIconPicker,
  type BundledIconPickerLabels,
} from "../../../components/icons/BundledIconPicker";
import type {
  IconGlyph,
  ThemedIcon,
} from "../../../components/icons/iconGlyph";
import { MiniAppInfoSection } from "../../../components/mini-app/MiniAppLayout";
import { classNames } from "../../../components/shared/classNames";
import { DocumentAvatarImage } from "../../../document-types/shared/avatar/DocumentAvatarImage";
import { ItemThumbnailImage } from "../../shared/explorer-items/itemVisual";
import { EXPLORER_LABELS } from "../labels";
import { ExplorerDocumentIcon } from "../shared/ExplorerDocumentIcon";
import "../../../components/mini-app/item-view/MiniAppItemView.css";

const ICON_COUNT_FORMATTER = new Intl.NumberFormat();

function formatExplorerIconCount(
  filteredCount: number,
  totalCount: number,
): string {
  const formattedFiltered = ICON_COUNT_FORMATTER.format(filteredCount);
  if (filteredCount === totalCount) {
    return EXPLORER_LABELS.iconPickerCountAll(formattedFiltered);
  }
  return EXPLORER_LABELS.iconPickerCountFiltered(
    formattedFiltered,
    ICON_COUNT_FORMATTER.format(totalCount),
  );
}

export interface ExplorerIconTabProps {
  readonly avatarPrecedenceNotice?: string | undefined;
  readonly canManageIcon: boolean;
  readonly defaultIcon: ThemedIcon;
  readonly hasAvatar?: boolean | undefined;
  readonly heading: string;
  readonly onSelectIcon: (icon: string | null) => Promise<boolean>;
  readonly readOnlyNotice: string;
  readonly selectedIcon: string | null;
  readonly subjectKey: string;
  readonly updateFailureLabel: string;
}

export function ExplorerIconTab(props: ExplorerIconTabProps) {
  const labels: BundledIconPickerLabels = {
    avatarPrecedenceNotice: props.avatarPrecedenceNotice,
    defaultBadge: EXPLORER_LABELS.iconPickerDefaultBadge,
    emptySearch: EXPLORER_LABELS.iconPickerEmptySearch,
    formatIconCount: formatExplorerIconCount,
    gridLabel: EXPLORER_LABELS.iconPickerGridLabel,
    loadCatalogFailure: EXPLORER_LABELS.iconPickerLoadFailure,
    loadingCatalog: EXPLORER_LABELS.iconPickerLoadingStatus,
    readOnlyNotice: props.readOnlyNotice,
    resetAction: EXPLORER_LABELS.iconPickerResetAction,
    retryAction: EXPLORER_LABELS.iconPickerRetryAction,
    savingStatus: EXPLORER_LABELS.iconPickerSavingStatus,
    searchLabel: EXPLORER_LABELS.iconPickerSearchLabel,
    searchPlaceholder: EXPLORER_LABELS.iconPickerSearchPlaceholder,
    updateFailure: props.updateFailureLabel,
  };

  return (
    <MiniAppInfoSection className="explorer-icon-tab" heading={props.heading}>
      <BundledIconPicker
        canEdit={props.canManageIcon}
        defaultIcon={props.defaultIcon}
        hasAvatar={props.hasAvatar}
        labels={labels}
        onSelectIcon={props.onSelectIcon}
        selectedIcon={props.selectedIcon}
        subjectKey={props.subjectKey}
      />
    </MiniAppInfoSection>
  );
}

/**
 * Header visual for Document Info: renders the document's avatar photo once
 * loaded (taking precedence over any custom icon), falling back to the custom
 * or document-kind glyph while no avatar is present.
 */
export function ExplorerDocumentInfoHeaderVisual(props: {
  readonly avatarFallbackIcon: IconGlyph | null;
  readonly avatarUrl: string | undefined;
  readonly documentKind: StoredDocumentKind;
  readonly icon: string | null;
  readonly thumbnailUrl?: string | undefined;
}) {
  if (props.avatarUrl && props.avatarFallbackIcon) {
    return (
      <DocumentAvatarImage
        fallbackIcon={props.avatarFallbackIcon}
        imageUrl={props.avatarUrl}
        size="medium"
      />
    );
  }
  const fallbackIcon = (
    <ExplorerDocumentIcon
      className="explorer-detail-header-icon"
      documentKind={props.documentKind}
      icon={props.icon}
    />
  );
  if (props.thumbnailUrl) {
    return (
      <ItemThumbnailImage
        className={classNames(
          "mini-app-item-thumb-image",
          "mini-app-item-thumb-image--summary",
          props.documentKind === "pdf" && "mini-app-item-thumb-image--pdf",
        )}
        fallback={fallbackIcon}
        src={props.thumbnailUrl}
      />
    );
  }
  return fallbackIcon;
}
