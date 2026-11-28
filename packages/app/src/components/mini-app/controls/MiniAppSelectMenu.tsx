import type { Icon } from "@phosphor-icons/react";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { Menu, type MenuPosition } from "@tearleads/windowing";
import {
  type CSSProperties,
  Fragment,
  type RefObject,
  useEffect,
  useRef,
} from "react";
import { classNames } from "../../shared/classNames";
import { MiniAppButton } from "./MiniAppButton";
import {
  getOptionElementId,
  type MiniAppSelectMenuController,
  type MiniAppSelectMenuOption,
  useMiniAppSelectMenuController,
} from "./MiniAppSelectMenuState";
import { highlightSelectMenuText } from "./miniAppSelectMenuSearch";
import "./MiniAppSelectMenu.css";

interface MiniAppSelectMenuProps {
  ariaLabel: string;
  className?: string | undefined;
  /** Accessible label for the clear-filter button inside a searchable menu. */
  clearSearchLabel?: string | undefined;
  disabled?: boolean;
  /** Shown inside a searchable menu when no options match the typed filter. */
  emptySearchLabel?: string | undefined;
  footerAction?:
    | {
        disabled?: boolean;
        icon: Icon;
        label: string;
        onSelect: () => void;
      }
    | undefined;
  /** Trigger element id, so a `<label htmlFor>` can target the combobox. */
  id?: string | undefined;
  onChange: (value: string) => void;
  options: ReadonlyArray<MiniAppSelectMenuOption>;
  placeholder?: string;
  portaled?: boolean;
  /**
   * Report picking the already-selected option as a change. Off by default,
   * like a native <select>, so a re-pick never triggers a no-op write.
   */
  reportReselect?: boolean;
  /** Enable a dynamic typeahead filter input inside the open dropdown. */
  searchable?: boolean | undefined;
  /** Placeholder / accessible name for the typeahead filter input. */
  searchPlaceholder?: string | undefined;
  selectRef?: RefObject<HTMLButtonElement | null>;
  value: string;
}

function HighlightedOptionText(props: {
  readonly terms: ReadonlyArray<string>;
  readonly text: string;
}) {
  if (props.terms.length === 0) {
    return props.text;
  }
  const segments = highlightSelectMenuText(props.text, props.terms);
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={`${index}-${segment.highlighted ? "h" : "p"}`}>
          {segment.highlighted ? <mark>{segment.text}</mark> : segment.text}
        </Fragment>
      ))}
    </>
  );
}

function MiniAppSelectMenuFooterAction(props: {
  action: NonNullable<MiniAppSelectMenuProps["footerAction"]>;
  close: () => void;
}) {
  const ActionIcon = props.action.icon;

  return (
    <button
      className="mini-app-select-menu-option"
      disabled={props.action.disabled}
      onClick={() => {
        props.action.onSelect();
        props.close();
      }}
      type="button"
    >
      <ActionIcon
        aria-hidden="true"
        className="mini-app-select-menu-icon"
        focusable="false"
        size={16}
        weight="regular"
      />
      <span className="mini-app-select-menu-label">{props.action.label}</span>
    </button>
  );
}

function MiniAppSelectMenuTrigger(props: {
  ariaLabel: string;
  controller: MiniAppSelectMenuController;
  disabled: boolean;
  hasFooter: boolean;
  id: string | undefined;
  optionCount: number;
  placeholder: string | undefined;
  selectRef: RefObject<HTMLButtonElement | null>;
  stopMouseDownPropagation: boolean;
}) {
  const { controller } = props;

  return (
    <MiniAppButton
      aria-activedescendant={controller.activeDescendant}
      aria-controls={controller.open ? controller.listboxId : undefined}
      aria-expanded={controller.open}
      aria-haspopup="listbox"
      aria-label={props.ariaLabel}
      className="mini-app-select-menu-trigger"
      disabled={props.disabled || (props.optionCount === 0 && !props.hasFooter)}
      id={props.id}
      onClick={() => {
        if (controller.open) {
          controller.close();
          return;
        }

        controller.openList();
      }}
      onKeyDown={controller.onKeyDown}
      onMouseDown={(event) => {
        if (props.stopMouseDownPropagation) {
          event.stopPropagation();
        }
      }}
      ref={props.selectRef}
      role="combobox"
    >
      <span className="mini-app-select-menu-value">
        {controller.selectedOption?.icon}
        <span className="mini-app-select-menu-label">
          {controller.selectedOption?.triggerLabel ??
            controller.selectedOption?.label ??
            props.placeholder}
        </span>
      </span>
      <CaretDownIcon
        aria-hidden="true"
        className={classNames(
          "mini-app-select-menu-caret",
          controller.open && "mini-app-select-menu-caret--open",
        )}
        focusable="false"
        size={14}
        weight="regular"
      />
    </MiniAppButton>
  );
}

function MiniAppSelectMenuSearchBox(props: {
  clearSearchLabel: string;
  controller: MiniAppSelectMenuController;
  placeholder: string;
}) {
  const { controller } = props;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus({ preventScroll: true });
    const end = input.value.length;
    if (end > 0) {
      input.setSelectionRange(end, end);
    }
  }, []);

  return (
    <div className="mini-app-select-menu-search">
      <MagnifyingGlassIcon
        aria-hidden="true"
        className="mini-app-select-menu-search-icon"
        focusable="false"
        size={14}
      />
      <input
        aria-activedescendant={controller.activeDescendant}
        aria-autocomplete="list"
        aria-controls={controller.listboxId}
        aria-label={props.placeholder}
        autoComplete="off"
        className="mini-app-select-menu-search-input"
        onChange={(event) => controller.setSearchQuery(event.target.value)}
        onKeyDown={controller.onSearchInputKeyDown}
        placeholder={props.placeholder}
        ref={inputRef}
        spellCheck={false}
        type="text"
        value={controller.searchQuery}
      />
      {controller.searchQuery.length > 0 ? (
        <button
          aria-label={props.clearSearchLabel}
          className="mini-app-select-menu-search-clear"
          onClick={() => {
            controller.setSearchQuery("");
            inputRef.current?.focus({ preventScroll: true });
          }}
          onMouseDown={(event) => event.preventDefault()}
          tabIndex={-1}
          title={props.clearSearchLabel}
          type="button"
        >
          <XIcon aria-hidden="true" focusable="false" size={12} />
        </button>
      ) : null}
    </div>
  );
}

function MiniAppSelectMenuOptionButton(params: {
  highlightTerms: ReadonlyArray<string>;
  highlighted: boolean;
  id: string;
  onHighlight: () => void;
  onSelect: () => void;
  option: MiniAppSelectMenuOption;
  selected: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const title = params.option.secondaryLabel
    ? `${params.option.label} — ${params.option.secondaryLabel}`
    : params.option.label;

  useEffect(() => {
    if (params.highlighted) {
      ref.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [params.highlighted]);

  return (
    <button
      ref={ref}
      aria-selected={params.selected}
      className="mini-app-select-menu-option"
      data-highlighted={params.highlighted || undefined}
      data-value={params.option.id}
      id={params.id}
      onClick={params.onSelect}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={params.onHighlight}
      role="option"
      tabIndex={-1}
      title={title}
      type="button"
    >
      {params.option.icon}
      <span className="mini-app-select-menu-label">
        <HighlightedOptionText
          terms={params.highlightTerms}
          text={params.option.label}
        />
      </span>
      {params.option.secondaryLabel ? (
        <span className="mini-app-select-menu-option-secondary">
          <HighlightedOptionText
            terms={params.highlightTerms}
            text={params.option.secondaryLabel}
          />
        </span>
      ) : null}
      {params.selected ? (
        <CheckIcon
          aria-hidden="true"
          className="mini-app-select-menu-check"
          focusable="false"
          size={14}
          weight="bold"
        />
      ) : null}
    </button>
  );
}

function MiniAppSelectMenuPopover(props: {
  clearSearchLabel: string;
  controller: MiniAppSelectMenuController;
  emptySearchLabel: string;
  footerAction: MiniAppSelectMenuProps["footerAction"];
  minWidth: number | undefined;
  popoverRef: RefObject<HTMLDivElement | null>;
  portaled: boolean;
  searchable: boolean;
  searchPlaceholder: string;
  value: string;
}) {
  const { controller } = props;

  const popoverStyle:
    | (CSSProperties & { "--mini-app-select-menu-trigger-width"?: string })
    | undefined =
    props.portaled && props.minWidth !== undefined
      ? { "--mini-app-select-menu-trigger-width": `${props.minWidth}px` }
      : undefined;

  return (
    <div
      ref={props.popoverRef}
      className={classNames(
        "mini-app-select-menu-popover",
        props.portaled && "mini-app-select-menu-popover--portal",
        props.searchable && "mini-app-select-menu-popover--searchable",
      )}
      style={popoverStyle}
    >
      {props.searchable ? (
        <MiniAppSelectMenuSearchBox
          clearSearchLabel={props.clearSearchLabel}
          controller={controller}
          placeholder={props.searchPlaceholder}
        />
      ) : null}
      <div
        className="mini-app-select-menu-list"
        id={controller.listboxId}
        role="listbox"
      >
        {controller.visibleOptions.length > 0 ? (
          controller.visibleOptions.map((option, index) => (
            <MiniAppSelectMenuOptionButton
              highlightTerms={controller.highlightTerms}
              highlighted={option.id === controller.highlightedId}
              id={getOptionElementId(controller.listboxId, index)}
              key={option.id}
              onHighlight={() => controller.setHighlightedId(option.id)}
              onSelect={() => controller.selectOption(option)}
              option={option}
              selected={option.id === props.value}
            />
          ))
        ) : props.searchable ? (
          <div className="mini-app-select-menu-empty" role="status">
            {props.emptySearchLabel}
          </div>
        ) : null}
      </div>
      {props.footerAction ? (
        <div className="mini-app-select-menu-footer">
          <MiniAppSelectMenuFooterAction
            action={props.footerAction}
            close={controller.close}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * A single-select dropdown styled as a custom combobox: a `MiniAppButton`
 * trigger opening an absolutely-positioned listbox of options, with keyboard
 * navigation. Optionally renders a typeahead filter box and/or a footer action.
 */
export function MiniAppSelectMenu(props: MiniAppSelectMenuProps) {
  const internalRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const selectRef = props.selectRef ?? internalRef;
  const disabled = props.disabled ?? false;
  const hasFooter = Boolean(props.footerAction);
  const portaled = props.portaled ?? false;
  const searchable = props.searchable ?? false;
  const controller = useMiniAppSelectMenuController({
    disabled,
    hasFooter,
    onChange: props.onChange,
    options: props.options,
    portalRef,
    reportReselect: props.reportReselect ?? false,
    searchable,
    selectRef,
    value: props.value,
  });
  const portalAnchor: {
    minWidth: number | undefined;
    position: MenuPosition;
  } | null = (() => {
    if (!controller.open || !portaled || !selectRef.current) {
      return null;
    }

    const rect = selectRef.current.getBoundingClientRect();
    return {
      minWidth: rect.width > 0 ? Math.ceil(rect.width) : undefined,
      position: { x: rect.left, y: rect.bottom },
    };
  })();
  const popover = controller.open ? (
    <MiniAppSelectMenuPopover
      clearSearchLabel={props.clearSearchLabel ?? "Clear filter"}
      controller={controller}
      emptySearchLabel={props.emptySearchLabel ?? "No matches"}
      footerAction={props.footerAction}
      minWidth={portalAnchor?.minWidth}
      popoverRef={portalRef}
      portaled={portaled}
      searchable={searchable}
      searchPlaceholder={props.searchPlaceholder ?? "Filter…"}
      value={props.value}
    />
  ) : null;

  return (
    <div
      className={classNames("mini-app-select-menu", props.className)}
      ref={controller.rootRef}
    >
      <MiniAppSelectMenuTrigger
        ariaLabel={props.ariaLabel}
        controller={controller}
        disabled={disabled}
        hasFooter={hasFooter}
        id={props.id}
        optionCount={props.options.length}
        placeholder={props.placeholder}
        selectRef={selectRef}
        stopMouseDownPropagation={portaled}
      />
      {portalAnchor ? (
        <Menu
          direction="down"
          keyboardNavigation={false}
          onClose={controller.close}
          position={portalAnchor.position}
        >
          {popover}
        </Menu>
      ) : (
        popover
      )}
    </div>
  );
}
