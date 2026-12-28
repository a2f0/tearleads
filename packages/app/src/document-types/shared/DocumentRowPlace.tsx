import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import "./DocumentRowPlace.css";

/** Which of a document's rows is open, as the document's host keeps it. */
export interface DocumentRowNavigation {
  /** Names the row's own Back, or null where the host has one to go by. */
  readonly backLabel: string | null;
  /** Shows the document again. */
  readonly closeRow: () => void;
  readonly openRow: (rowId: string) => void;
  readonly openRowId: string | null;
}

/** What a row was last opened from. */
interface DocumentRowOpener {
  readonly element: HTMLElement | null;
  readonly rowId: string;
}

interface DocumentRowPlaceValue {
  readonly backLabel: string | null;
  readonly closeRow: () => void;
  /** Whether the open row's detail is on screen, over the document. */
  readonly isRowShown: boolean;
  /** Opens a row's detail from `opener`, which focus comes back to. */
  readonly openRow: (rowId: string, opener: HTMLElement | null) => void;
  readonly openRowId: string | null;
  readonly openerRef: { current: DocumentRowOpener | null };
  readonly setRowShown: (shown: boolean) => void;
  /** Where the open row's detail is drawn. */
  readonly slot: HTMLElement | null;
}

// A document drawn outside a place has nowhere to open a row.
const DocumentRowPlaceContext = createContext<DocumentRowPlaceValue>({
  backLabel: null,
  closeRow: () => undefined,
  isRowShown: false,
  openerRef: { current: null },
  openRow: () => undefined,
  openRowId: null,
  setRowShown: () => undefined,
  slot: null,
});

export function useDocumentRowPlace(): DocumentRowPlaceValue {
  return useContext(DocumentRowPlaceContext);
}

function useLocalDocumentRow(): DocumentRowNavigation {
  const [openRowId, setOpenRowId] = useState<string | null>(null);
  return useMemo(
    () => ({
      backLabel: "Back to Document",
      closeRow: () => setOpenRowId(null),
      openRow: setOpenRowId,
      openRowId,
    }),
    [openRowId],
  );
}

/**
 * The place a document fills in its host. A row of the document opens its
 * detail there, over the document and everything beside it: they stay mounted,
 * so an entry being typed is still there after. `navigation` puts the open row
 * on the host's route; without it, the place keeps the row itself.
 */
export function DocumentRowPlace({
  children,
  navigation,
}: PropsWithChildren<{ navigation?: DocumentRowNavigation | undefined }>) {
  const local = useLocalDocumentRow();
  const { backLabel, closeRow, openRow, openRowId } = navigation ?? local;
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [isRowShown, setRowShown] = useState(false);
  const openerRef = useRef<DocumentRowOpener | null>(null);
  useEffect(() => {
    if (openerRef.current?.rowId !== openRowId) {
      openerRef.current = null;
    }
  }, [openRowId]);
  const openRowFrom = useCallback(
    (rowId: string, opener: HTMLElement | null) => {
      openerRef.current = { element: opener, rowId };
      openRow(rowId);
    },
    [openRow],
  );
  const value = useMemo(
    () => ({
      backLabel,
      closeRow,
      isRowShown,
      openerRef,
      openRow: openRowFrom,
      openRowId,
      setRowShown,
      slot,
    }),
    [backLabel, closeRow, isRowShown, openRowFrom, openRowId, slot],
  );

  return (
    <DocumentRowPlaceContext.Provider value={value}>
      {children}
      <div className="document-row-slot" ref={setSlot} />
    </DocumentRowPlaceContext.Provider>
  );
}
