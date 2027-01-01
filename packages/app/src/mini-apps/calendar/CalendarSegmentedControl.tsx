/** Buttons in a row, of which one is pressed. */
export function CalendarSegmentedControl<
  Value extends number | string,
>(params: {
  readonly className?: string;
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (value: Value) => void;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly value: Value;
  }>;
  readonly value: Value;
}) {
  const { className, disabled, label, onChange, options, value } = params;
  return (
    <fieldset
      aria-label={label}
      className={
        className ? `calendar-segmented ${className}` : "calendar-segmented"
      }
    >
      {options.map((option) => (
        <button
          key={option.value}
          aria-pressed={value === option.value}
          className={
            value === option.value
              ? "calendar-segmented-btn calendar-segmented-btn--active"
              : "calendar-segmented-btn"
          }
          disabled={disabled}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}
