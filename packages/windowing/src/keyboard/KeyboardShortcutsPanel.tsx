import { Fragment, type RefObject } from "react";
import { useWindowingIcons } from "../icons/WindowingIcons";
import {
  formatKeyboardShortcutKey,
  type KeyboardShortcutChord,
  type KeyboardShortcutEntry,
  type KeyboardShortcutSection,
} from "./keyboardShortcuts";
import "./KeyboardShortcuts.css";

function ShortcutChord({ chord }: { readonly chord: KeyboardShortcutChord }) {
  return (
    <span className="keyboard-shortcuts-chord">
      {chord.map((key, keyIndex) => {
        const display = formatKeyboardShortcutKey(key);
        return (
          <Fragment key={`${keyIndex}-${key}`}>
            {keyIndex > 0 && (
              <span aria-hidden="true" className="keyboard-shortcuts-joiner">
                +
              </span>
            )}
            {display.kind === "hint" ? (
              <span className="keyboard-shortcuts-hint-token">
                {display.label}
              </span>
            ) : display.accessibleLabel ? (
              <kbd
                className="keyboard-shortcuts-key"
                title={display.accessibleLabel}
              >
                <span aria-hidden="true">{display.label}</span>
                <span className="keyboard-shortcuts-sr-only">
                  {display.accessibleLabel}
                </span>
              </kbd>
            ) : (
              <kbd className="keyboard-shortcuts-key">{display.label}</kbd>
            )}
          </Fragment>
        );
      })}
    </span>
  );
}

function ShortcutRow({ entry }: { readonly entry: KeyboardShortcutEntry }) {
  return (
    <li className="keyboard-shortcuts-row">
      <span className="keyboard-shortcuts-description">
        {entry.description}
      </span>
      <span className="keyboard-shortcuts-chords">
        {entry.chords.map((chord, chordIndex) => (
          <Fragment key={`${chordIndex}-${chord.join("+")}`}>
            {chordIndex > 0 && (
              <span aria-hidden="true" className="keyboard-shortcuts-alt">
                /
              </span>
            )}
            <ShortcutChord chord={chord} />
          </Fragment>
        ))}
      </span>
    </li>
  );
}

function ShortcutSectionView({
  section,
}: {
  readonly section: KeyboardShortcutSection;
}) {
  const SectionIcon = section.icon;
  return (
    <section
      className="keyboard-shortcuts-section"
      data-active-app={section.badge ? "true" : undefined}
    >
      <header className="keyboard-shortcuts-section-header">
        {SectionIcon && (
          <SectionIcon
            aria-hidden="true"
            className="keyboard-shortcuts-section-icon"
            focusable="false"
            size={15}
          />
        )}
        <h3 className="keyboard-shortcuts-section-title">{section.title}</h3>
        {section.badge && (
          <span className="keyboard-shortcuts-badge">{section.badge}</span>
        )}
      </header>
      <ul className="keyboard-shortcuts-list">
        {section.shortcuts.map((entry) => (
          <ShortcutRow entry={entry} key={entry.id} />
        ))}
      </ul>
    </section>
  );
}

export interface KeyboardShortcutsPanelProps {
  /** Ref attached to the scrollable sections container. */
  readonly bodyRef?: RefObject<HTMLDivElement | null> | undefined;
  /** Ref attached to the optional close button. */
  readonly closeButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
  /** Heading element id for `aria-labelledby` on an outer dialog. */
  readonly headingId?: string | undefined;
  /** Shows a header close button when provided. */
  readonly onClose?: (() => void) | undefined;
  /** Resolved shortcut sections to display. */
  readonly sections: ReadonlyArray<KeyboardShortcutSection>;
  /** Optional toggle key hint displayed in the header (for example `"?"`). */
  readonly shortcutHint?: string | null | undefined;
  /** Panel heading. Defaults to `"Keyboard Shortcuts"`. */
  readonly title?: string | undefined;
}

/**
 * Reusable presentation of resolved keyboard shortcut sections: an optional
 * highlighted active-app card above a responsive grid of framework and host
 * shortcut groups.
 */
export function KeyboardShortcutsPanel({
  bodyRef,
  closeButtonRef,
  headingId,
  onClose,
  sections,
  shortcutHint,
  title = "Keyboard Shortcuts",
}: KeyboardShortcutsPanelProps) {
  const { close: CloseIcon, keyboardShortcuts: KeyboardIcon } =
    useWindowingIcons();
  return (
    <div className="keyboard-shortcuts-panel">
      <header className="keyboard-shortcuts-header">
        <div className="keyboard-shortcuts-heading">
          <KeyboardIcon
            aria-hidden="true"
            className="keyboard-shortcuts-header-icon"
            focusable="false"
            size={18}
          />
          <h2 className="keyboard-shortcuts-title" id={headingId}>
            {title}
          </h2>
        </div>
        <div className="keyboard-shortcuts-header-actions">
          {shortcutHint && (
            <span className="keyboard-shortcuts-toggle-hint">
              <kbd className="keyboard-shortcuts-key">{shortcutHint}</kbd> to
              toggle
            </span>
          )}
          {onClose && (
            <button
              aria-label={`Close ${title.toLowerCase()}`}
              className="keyboard-shortcuts-close"
              onClick={onClose}
              ref={closeButtonRef}
              title="Close"
              type="button"
            >
              <CloseIcon aria-hidden="true" focusable="false" size={16} />
            </button>
          )}
        </div>
      </header>
      <div className="keyboard-shortcuts-body" ref={bodyRef}>
        {sections.map((section) => (
          <ShortcutSectionView key={section.id} section={section} />
        ))}
      </div>
    </div>
  );
}
