import type { DocumentRow } from "@tearleads/client-sdk";
import {
  MiniAppActions,
  MiniAppButton,
} from "../../components/mini-app/MiniAppLayout";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import { DocumentRowDetail } from "../shared/DocumentRowDetail";
import {
  resolveTrackerCellWriter,
  resolveTrackerRowWriter,
} from "../shared/tracker/trackerRows";
import {
  CONTACT_ADDRESS_FIELD_DESCRIPTORS,
  readContactAddressFields,
} from "./contactAddressModel";

export function ContactAddressesCard(props: {
  row: DocumentRow;
  isEditing: boolean;
  disabled: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onDetails: (opener: HTMLElement) => void;
}) {
  const values = readContactAddressFields(props.row.fields);
  const title = values.label || "Address";
  return (
    <fieldset aria-label={title} className="contact-addresses-card">
      <h4>{title}</h4>
      <dl>
        {CONTACT_ADDRESS_FIELD_DESCRIPTORS.filter(
          ({ key }) => key !== "label" && values[key],
        ).map(({ key, label }) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{values[key]}</dd>
          </div>
        ))}
      </dl>
      <MiniAppActions>
        {props.isEditing ? (
          <MiniAppButton disabled={props.disabled} onClick={props.onEdit}>
            Edit address
          </MiniAppButton>
        ) : null}
        {props.isEditing ? (
          <MiniAppButton
            disabled={props.disabled}
            onClick={props.onRemove}
            variant="danger"
          >
            Remove address
          </MiniAppButton>
        ) : null}
        <MiniAppButton
          onClick={(event) => props.onDetails(event.currentTarget)}
        >
          Details / attribution
        </MiniAppButton>
      </MiniAppActions>
    </fieldset>
  );
}

export function ContactAddressesDetails(props: {
  contactName?: string | undefined;
  row: DocumentRow;
  currentAuthorId: string | null;
  resolveRowWriter?: RowWriterResolver | undefined;
}) {
  const { contactName, row, resolveRowWriter } = props;
  const address = readContactAddressFields(row.fields).label || "Address";
  return (
    <DocumentRowDetail
      title={`${contactName ? `${contactName}: ` : ""}${address} — attribution`}
      fields={CONTACT_ADDRESS_FIELD_DESCRIPTORS.map(({ key, label }) => ({
        label,
        value: row.fields[key] ?? "",
        writerUserId: resolveTrackerCellWriter(
          row.fieldEditors[key] ?? null,
          resolveRowWriter,
        ),
      }))}
      createdAt={row.createdAt}
      createdBy={resolveTrackerRowWriter(
        row.createdByPeer,
        row.createdBy,
        resolveRowWriter,
      )}
      updatedAt={row.updatedAt}
      updatedBy={resolveTrackerRowWriter(
        row.updatedByPeer,
        row.updatedBy,
        resolveRowWriter,
      )}
      currentAuthorId={props.currentAuthorId}
      showFieldValues={false}
    />
  );
}
