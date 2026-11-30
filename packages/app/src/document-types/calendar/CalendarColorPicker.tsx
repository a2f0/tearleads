import { useId } from "react";
import {
  CALENDAR_COLORS,
  type CalendarColorId,
  resolveCalendarColorId,
} from "./calendarColors";

export function CalendarColorPicker(params: {
  disabled?: boolean | undefined;
  label?: string | undefined;
  onChange: (color: CalendarColorId) => void;
  value: string;
}) {
  const {
    disabled = false,
    label = "Calendar color",
    onChange,
    value,
  } = params;
  const groupName = useId();
  const selected = resolveCalendarColorId(value);

  return (
    <div aria-label={label} className="calendar-color-picker" role="radiogroup">
      {CALENDAR_COLORS.map((option) => {
        const checked = option.id === selected;
        return (
          <input
            key={option.id}
            aria-label={option.label}
            checked={checked}
            className={
              checked
                ? "calendar-color-swatch calendar-color-swatch--selected"
                : "calendar-color-swatch"
            }
            disabled={disabled}
            name={groupName}
            onChange={() => onChange(option.id)}
            style={{ backgroundColor: option.cssVar }}
            title={option.label}
            type="radio"
            value={option.id}
          />
        );
      })}
    </div>
  );
}
