import type { RefObject } from "react";
import { ContainerSelect } from "../../shared/containers/ContainerSelect";
import type { MoveTargetOption } from "../model/targetOptions";

interface ExplorerTargetSelectProps {
  ariaLabel: string;
  disabled: boolean;
  onChange: (value: string) => void;
  options: ReadonlyArray<MoveTargetOption>;
  selectRef: RefObject<HTMLButtonElement | null>;
  value: string;
}

export function ExplorerTargetSelect(props: ExplorerTargetSelectProps) {
  return (
    <ContainerSelect
      ariaLabel={props.ariaLabel}
      disabled={props.disabled}
      onChange={props.onChange}
      options={props.options}
      placeholder="Choose destination"
      selectRef={props.selectRef}
      value={props.value}
    />
  );
}
