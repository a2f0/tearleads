import "./ContactAddresses.css";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import { useDocumentRowPlace } from "../shared/DocumentRowPlace";
import {
  ContactAddressesCard,
  ContactAddressesDetails,
} from "./ContactAddressesCard";
import { ContactAddressesEditor } from "./ContactAddressesEditor";
import {
  isContactAddressRow,
  readContactAddressFields,
} from "./contactAddressModel";
import {
  type ContactAddressEditorInput,
  useContactAddressEditor,
} from "./useContactAddressEditor";

interface ContactAddressesProps extends ContactAddressEditorInput {
  /** Whose addresses they are, where nothing beside an open one says so. */
  contactName?: string | undefined;
  currentAuthorId: string | null;
  resolveRowWriter?: RowWriterResolver | undefined;
}

export function ContactAddresses(props: ContactAddressesProps) {
  const editor = useContactAddressEditor(props);
  const { state, dispatch } = editor;
  const { openRow, openRowId } = useDocumentRowPlace();
  const addresses = props.rows?.filter(isContactAddressRow) ?? [];
  if (!props.isEditing && props.rows !== undefined && addresses.length === 0) {
    return null;
  }
  const detail = addresses.find((row) => row.id === openRowId);
  const error =
    state.status === "editing" || state.status === "removeFailed"
      ? state.error
      : null;
  return (
    <section aria-label="Addresses" className="contact-addresses">
      <h3>Addresses</h3>
      {props.rows === undefined ? (
        <MiniAppStatus>Loading addresses…</MiniAppStatus>
      ) : null}
      {props.isEditing && props.rows !== undefined ? (
        <MiniAppButton
          disabled={!editor.writable || state.status !== "idle"}
          onClick={() =>
            dispatch({
              type: "edit",
              id: null,
              values: readContactAddressFields({}),
            })
          }
        >
          Add address
        </MiniAppButton>
      ) : null}
      {error ? (
        <MiniAppStatus role="alert" tone="error">
          {error}
        </MiniAppStatus>
      ) : null}
      <ContactAddressRemovalRecovery editor={editor} />
      <ContactAddressesEditor editor={editor} />
      {addresses.map((row) => (
        <ContactAddressesCard
          key={row.id}
          row={row}
          isEditing={props.isEditing}
          disabled={!editor.writable || state.status !== "idle"}
          onEdit={() =>
            dispatch({
              type: "edit",
              id: row.id,
              values: readContactAddressFields(row.fields),
            })
          }
          onRemove={() => editor.remove(row.id)}
          onDetails={(opener) => openRow(row.id, opener)}
        />
      ))}
      {addresses.length > 0 && (
        <p className="contact-addresses-attribution-note">
          Attribution identifies signed uploaders, not necessarily the original
          authors. Times are client-supplied; this is not a full edit history.
        </p>
      )}
      {detail ? (
        <ContactAddressesDetails
          contactName={props.contactName}
          row={detail}
          currentAuthorId={props.currentAuthorId}
          resolveRowWriter={props.resolveRowWriter}
        />
      ) : null}
    </section>
  );
}

function ContactAddressRemovalRecovery({
  editor,
}: {
  editor: ReturnType<typeof useContactAddressEditor>;
}) {
  const { state, dispatch } = editor;
  if (state.status !== "removeFailed") return null;
  return (
    <>
      <MiniAppButton
        disabled={!editor.writable}
        onClick={() => editor.remove(state.id)}
      >
        Retry address removal
      </MiniAppButton>
      {state.recovery === "none" ? (
        <MiniAppButton onClick={() => dispatch({ type: "cancel" })}>
          Dismiss address removal
        </MiniAppButton>
      ) : null}
    </>
  );
}
