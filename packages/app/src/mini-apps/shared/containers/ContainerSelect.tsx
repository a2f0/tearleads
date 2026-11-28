import { type RefObject, useMemo } from "react";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { ContainerIcon } from "./ContainerIcon";
import type { ContainerSelectOption } from "./containerTreeModel";

export const CONTAINER_SELECT_LABELS = {
  clearSearch: "Clear folder filter",
  emptySearch: "No matching folders",
  placeholder: "Choose folder",
  searchPlaceholder: "Search folders…",
} as const;

interface ContainerSelectProps {
  ariaLabel: string;
  className?: string | undefined;
  clearSearchLabel?: string | undefined;
  disabled?: boolean | undefined;
  emptySearchLabel?: string | undefined;
  onChange: (value: string) => void;
  options: ReadonlyArray<ContainerSelectOption>;
  placeholder?: string | undefined;
  portaled?: boolean | undefined;
  searchable?: boolean | undefined;
  searchPlaceholder?: string | undefined;
  selectRef?: RefObject<HTMLButtonElement | null> | undefined;
  value: string;
}

export function ContainerSelect(props: ContainerSelectProps) {
  const options = useMemo(
    () =>
      props.options.map((option) => ({
        icon: (
          <ContainerIcon
            className="mini-app-select-menu-icon"
            icon={option.icon}
          />
        ),
        id: option.id,
        label: option.label,
        ...(option.secondaryLabel
          ? { secondaryLabel: option.secondaryLabel }
          : {}),
      })),
    [props.options],
  );

  return (
    <MiniAppSelectMenu
      ariaLabel={props.ariaLabel}
      clearSearchLabel={
        props.clearSearchLabel ?? CONTAINER_SELECT_LABELS.clearSearch
      }
      emptySearchLabel={
        props.emptySearchLabel ?? CONTAINER_SELECT_LABELS.emptySearch
      }
      onChange={props.onChange}
      options={options}
      placeholder={props.placeholder ?? CONTAINER_SELECT_LABELS.placeholder}
      searchable={props.searchable ?? true}
      searchPlaceholder={
        props.searchPlaceholder ?? CONTAINER_SELECT_LABELS.searchPlaceholder
      }
      value={props.value}
      {...(props.className !== undefined ? { className: props.className } : {})}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.portaled !== undefined ? { portaled: props.portaled } : {})}
      {...(props.selectRef !== undefined ? { selectRef: props.selectRef } : {})}
    />
  );
}
