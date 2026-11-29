import type { Icon } from "@phosphor-icons/react";
import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  BundledIconPicker,
  type BundledIconPickerLabels,
} from "../../../components/icons/BundledIconPicker";
import { MiniAppInfoSection } from "../../../components/mini-app/MiniAppLayout";
import { DocumentAvatarImage } from "../../../document-types/shared/avatar/DocumentAvatarImage";
import { EXPLORER_LABELS } from "../labels";
import { ExplorerDocumentIcon } from "../shared/ExplorerDocumentIcon";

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
  readonly defaultSlug: string;
  readonly hasAvatar?: boolean | undefined;
  readonly hasStoredOverride?: boolean | undefined;
  readonly heading: string;
  readonly onSelectSlug: (slug: string) => Promise<boolean>;
  readonly readOnlyNotice: string;
  readonly selectedSlug: string;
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
        defaultSlug={props.defaultSlug}
        hasAvatar={props.hasAvatar}
        hasStoredOverride={props.hasStoredOverride}
        labels={labels}
        onSelectSlug={props.onSelectSlug}
        selectedSlug={props.selectedSlug}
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
  readonly avatarFallbackIcon: Icon | null;
  readonly avatarUrl: string | undefined;
  readonly documentKind: StoredDocumentKind;
  readonly icon: string | null;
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
  return (
    <ExplorerDocumentIcon
      className="explorer-detail-header-icon"
      documentKind={props.documentKind}
      icon={props.icon}
    />
  );
}
