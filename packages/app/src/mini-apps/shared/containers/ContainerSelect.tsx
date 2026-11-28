import { type RefObject, useMemo } from "react";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { ContainerIcon } from "./ContainerIcon";
import type { ContainerSelectOption } from "./containerTreeModel";

interface ContainerSelectProps {
  ariaLabel: string;
  className?: string | undefined;
  disabled?: boolean | undefined;
  onChange: (value: string) => void;
  options: ReadonlyArray<ContainerSelectOption>;
  placeholder?: string | undefined;
  portaled?: boolean | undefined;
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
      onChange={props.onChange}
      options={options}
      placeholder={props.placeholder ?? "Choose folder"}
      value={props.value}
      {...(props.className !== undefined ? { className: props.className } : {})}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.portaled !== undefined ? { portaled: props.portaled } : {})}
      {...(props.selectRef !== undefined ? { selectRef: props.selectRef } : {})}
    />
  );
}
