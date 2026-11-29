import {
  BundledIconPicker,
  type BundledIconPickerLabels,
} from "../../../components/icons/BundledIconPicker";
import { MiniAppInfoSection } from "../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../labels";

export interface ExplorerIconTabProps {
  readonly avatarPrecedenceNotice?: string | undefined;
  readonly canManageIcon: boolean;
  readonly defaultSlug: string;
  readonly hasAvatar?: boolean | undefined;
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
    gridLabel: EXPLORER_LABELS.iconPickerGridLabel,
    readOnlyNotice: props.readOnlyNotice,
    resetAction: EXPLORER_LABELS.iconPickerResetAction,
    savingStatus: EXPLORER_LABELS.iconPickerSavingStatus,
    searchLabel: EXPLORER_LABELS.iconPickerSearchLabel,
    searchPlaceholder: EXPLORER_LABELS.iconPickerSearchPlaceholder,
    updateFailure: props.updateFailureLabel,
  };

  return (
    <MiniAppInfoSection heading={props.heading}>
      <BundledIconPicker
        canEdit={props.canManageIcon}
        defaultSlug={props.defaultSlug}
        hasAvatar={props.hasAvatar}
        labels={labels}
        onSelectSlug={props.onSelectSlug}
        selectedSlug={props.selectedSlug}
        subjectKey={props.subjectKey}
      />
    </MiniAppInfoSection>
  );
}
