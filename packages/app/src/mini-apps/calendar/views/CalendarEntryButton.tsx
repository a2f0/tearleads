import {
  type ButtonHTMLAttributes,
  createContext,
  type PropsWithChildren,
  useContext,
} from "react";
import { useFocusOnMount } from "../../../components/mini-app/useFocusOnMount";
import type { CalendarRenderedOccurrence } from "../model/calendarViewModel";

const VisitedOccurrenceContext = createContext<string | null>(null);

/** The occurrence the reader comes back from, whose button takes focus. */
export const CalendarVisitedOccurrenceProvider =
  VisitedOccurrenceContext.Provider;

/** An occurrence in any of the views, which opens it. */
export function CalendarEntryButton({
  entry,
  hasDateMenu = false,
  onOpenEntry,
  style,
  ...props
}: PropsWithChildren<{
  entry: CalendarRenderedOccurrence;
  /** Whether a right-click opens the menu of the day, as beside the entry. */
  hasDateMenu?: boolean | undefined;
  onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}> &
  Pick<
    ButtonHTMLAttributes<HTMLButtonElement>,
    "className" | "style" | "title"
  >) {
  const visitedKey = useContext(VisitedOccurrenceContext);
  const buttonRef = useFocusOnMount<HTMLButtonElement>(
    visitedKey === entry.occurrence.occurrenceKey,
  );
  return (
    <button
      {...props}
      data-calendar-entry={hasDateMenu ? undefined : "true"}
      onClick={() => onOpenEntry(entry)}
      ref={buttonRef}
      style={{ backgroundColor: entry.colorCssVar, ...style }}
      type="button"
    />
  );
}
