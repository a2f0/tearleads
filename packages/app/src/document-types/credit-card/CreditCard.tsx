import {
  CREDIT_CARD_ATTACHMENT_SLOTS,
  type CreditCardDocumentFields,
  readCreditCardFields,
} from "@tearleads/app-domain/document-types/credit-card/creditCardDocument";
import { useEffect, useId, useState } from "react";
import type { useDocument } from "../../stores/documents/DocumentsProvider";
import { DocumentAttachmentSlots } from "../shared/DocumentAttachmentSlots";
import { DocumentSecretActions } from "../shared/DocumentSecretActions";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
  useStructuredDocumentEditAction,
} from "../shared/structured/StructuredDocument";
import { useAttachedStructuredDocument } from "../shared/structured/useAttachedStructuredDocument";
import {
  CREDIT_CARD_CVV_REVEAL_LABEL,
  CREDIT_CARD_NUMBER_REVEAL_LABEL,
  CreditCardSecretField,
  CreditCardTextField,
  formatMaskedCardNumber,
  formatMaskedCvv,
  hasCreditCardValue,
  useCreditCardReveal,
} from "./CreditCardFieldRows";

type CreditCardStructuredFieldSetter = ReturnType<
  typeof useDocument
>["setStructuredFields"];

interface CreditCardInputIds {
  cardNumber: string;
  cvvCode: string;
  expirationDate: string;
  issuer: string;
  nameOnCard: string;
}

function useCreditCardEditReveal(
  cardNumber: string,
  ready: boolean,
  onCardNumberChange: (value: string) => void,
) {
  const [numberVisibility, setNumberVisibility] = useState<{
    revealed: boolean;
    sourceValue: string;
    value: string;
  } | null>(null);
  const [isCvvCodeRevealed, setIsCvvCodeRevealed] = useState(false);
  useEffect(() => {
    if (numberVisibility === null) return;
    if (
      numberVisibility.value === cardNumber &&
      numberVisibility.sourceValue !== cardNumber
    ) {
      setNumberVisibility({ ...numberVisibility, sourceValue: cardNumber });
    } else if (
      numberVisibility.value !== cardNumber &&
      numberVisibility.sourceValue !== cardNumber
    ) {
      setNumberVisibility(null);
    }
  }, [cardNumber, numberVisibility]);
  // An empty number starts visible. A typed value keeps the current choice;
  // a different non-empty value arriving from sync starts masked.
  const isCardNumberRevealed =
    numberVisibility?.value === cardNumber
      ? numberVisibility.revealed
      : ready && !hasCreditCardValue(cardNumber);

  return {
    isCardNumberRevealed,
    isCvvCodeRevealed,
    onCardNumberChange: (value: string) => {
      setNumberVisibility({
        revealed: isCardNumberRevealed,
        sourceValue: cardNumber,
        value,
      });
      onCardNumberChange(value);
    },
    toggleCardNumber: () =>
      setNumberVisibility({
        revealed: !isCardNumberRevealed,
        sourceValue: cardNumber,
        value: cardNumber,
      }),
    toggleCvvCode: () => setIsCvvCodeRevealed((revealed) => !revealed),
  };
}

function CreditCardReadFields(params: { fields: CreditCardDocumentFields }) {
  const { fields } = params;
  const {
    isCardNumberRevealed,
    isCvvCodeRevealed,
    toggleCardNumber,
    toggleCvvCode,
  } = useCreditCardReveal();

  return (
    <StructuredDocumentReadFields
      fields={[
        { fieldKey: "issuer", label: "Issuer", value: fields.issuer },
        {
          // Nothing to unmask or copy when the field is empty, so the controls
          // are dropped rather than shown as buttons that do nothing.
          action: hasCreditCardValue(fields.cardNumber) ? (
            <DocumentSecretActions
              isRevealed={isCardNumberRevealed}
              label={CREDIT_CARD_NUMBER_REVEAL_LABEL}
              onToggle={toggleCardNumber}
              value={fields.cardNumber}
            />
          ) : undefined,
          displayValue: isCardNumberRevealed
            ? undefined
            : formatMaskedCardNumber(fields.cardNumber),
          fieldKey: "cardNumber",
          label: "Card Number",
          masked:
            hasCreditCardValue(fields.cardNumber) && !isCardNumberRevealed,
          value: fields.cardNumber,
        },
        {
          fieldKey: "nameOnCard",
          label: "Name on Card",
          value: fields.nameOnCard,
        },
        {
          fieldKey: "expirationDate",
          label: "Expiration Date",
          value: fields.expirationDate,
        },
        {
          action: hasCreditCardValue(fields.cvvCode) ? (
            <DocumentSecretActions
              isRevealed={isCvvCodeRevealed}
              label={CREDIT_CARD_CVV_REVEAL_LABEL}
              onToggle={toggleCvvCode}
              value={fields.cvvCode}
            />
          ) : undefined,
          displayValue: isCvvCodeRevealed
            ? undefined
            : formatMaskedCvv(fields.cvvCode),
          fieldKey: "cvvCode",
          label: "CVV Code",
          masked: hasCreditCardValue(fields.cvvCode) && !isCvvCodeRevealed,
          value: fields.cvvCode,
        },
      ]}
    />
  );
}

function CreditCardEditFields(params: {
  disabled: boolean;
  fields: CreditCardDocumentFields;
  inputIds: CreditCardInputIds;
  onChange: (patch: Partial<CreditCardDocumentFields>) => void;
  ready: boolean;
}) {
  const { disabled, fields, inputIds, onChange, ready } = params;
  const reveal = useCreditCardEditReveal(
    fields.cardNumber,
    ready,
    (cardNumber) => onChange({ cardNumber }),
  );

  return (
    <StructuredDocumentFields>
      <CreditCardTextField
        disabled={disabled}
        inputId={inputIds.issuer}
        inputLabel="Credit card issuer"
        label="Issuer"
        onChange={(issuer) => onChange({ issuer })}
        placeholder="Bank of Example"
        ready={ready}
        value={fields.issuer}
      />
      <CreditCardSecretField
        autoComplete="cc-number"
        disabled={disabled}
        inputId={inputIds.cardNumber}
        inputLabel="Credit card number"
        isRevealed={reveal.isCardNumberRevealed}
        label="Card Number"
        onChange={reveal.onCardNumberChange}
        onToggle={reveal.toggleCardNumber}
        placeholder="4111 1111 1111 1111"
        ready={ready}
        revealLabel={CREDIT_CARD_NUMBER_REVEAL_LABEL}
        value={fields.cardNumber}
      />
      <CreditCardTextField
        autoComplete="cc-name"
        disabled={disabled}
        inputId={inputIds.nameOnCard}
        inputLabel="Name on card"
        label="Name on Card"
        onChange={(nameOnCard) => onChange({ nameOnCard })}
        placeholder="Ada Lovelace"
        ready={ready}
        value={fields.nameOnCard}
      />
      <StructuredDocumentField
        inputId={inputIds.expirationDate}
        label="Expiration Date"
      >
        <input
          id={inputIds.expirationDate}
          aria-label="Credit card expiration date"
          type="month"
          value={fields.expirationDate}
          onChange={(event) => onChange({ expirationDate: event.target.value })}
          disabled={disabled}
          autoComplete="cc-exp"
        />
      </StructuredDocumentField>
      <CreditCardSecretField
        autoComplete="cc-csc"
        disabled={disabled}
        inputId={inputIds.cvvCode}
        inputLabel="Credit card CVV code"
        isRevealed={reveal.isCvvCodeRevealed}
        label="CVV Code"
        maxLength={4}
        onChange={(cvvCode) => onChange({ cvvCode })}
        onToggle={reveal.toggleCvvCode}
        placeholder="123"
        ready={ready}
        revealLabel={CREDIT_CARD_CVV_REVEAL_LABEL}
        value={fields.cvvCode}
      />
    </StructuredDocumentFields>
  );
}

export function CreditCardFields(params: {
  disabled?: boolean | undefined;
  fields: CreditCardDocumentFields;
  inputIds: CreditCardInputIds;
  isEditing: boolean;
  onChange: (patch: Partial<CreditCardDocumentFields>) => void;
  ready: boolean;
}) {
  if (!params.isEditing) {
    return <CreditCardReadFields fields={params.fields} />;
  }

  return (
    <CreditCardEditFields
      disabled={params.disabled ?? false}
      fields={params.fields}
      inputIds={params.inputIds}
      onChange={params.onChange}
      ready={params.ready}
    />
  );
}

export function CreditCardDocumentFieldsPane(params: {
  canWrite: boolean;
  fields: CreditCardDocumentFields;
  inputIds: CreditCardInputIds;
  isEditing: boolean;
  onToggleEditing: () => void;
  ready: boolean;
  setStructuredFields: CreditCardStructuredFieldSetter;
}) {
  useStructuredDocumentEditAction({
    disabled: !params.ready || !params.canWrite,
    id: "credit-card-toggle-edit",
    isEditing: params.isEditing,
    onToggleEditing: params.onToggleEditing,
  });

  return (
    <CreditCardFields
      disabled={!params.ready || !params.canWrite}
      fields={params.fields}
      inputIds={params.inputIds}
      isEditing={params.isEditing && params.canWrite}
      onChange={(patch) => {
        if (params.canWrite) {
          params.setStructuredFields("credit_card", patch);
        }
      }}
      ready={params.ready}
    />
  );
}

interface CreditCardProps {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}

export function CreditCard(params: CreditCardProps) {
  const doc = useAttachedStructuredDocument({
    containerId: params.containerId,
    documentLabel: "credit card",
    initialEditing: params.initialEditing,
    localId: params.localId,
    readFields: readCreditCardFields,
    slots: CREDIT_CARD_ATTACHMENT_SLOTS,
  });
  const inputIds = {
    cardNumber: useId(),
    cvvCode: useId(),
    expirationDate: useId(),
    issuer: useId(),
    nameOnCard: useId(),
  };
  return (
    <StructuredDocument
      attachments={<DocumentAttachmentSlots {...doc.slotsProps} />}
      fields={
        <CreditCardDocumentFieldsPane
          canWrite={doc.canWrite}
          fields={doc.fields}
          inputIds={inputIds}
          isEditing={doc.isEditing}
          onToggleEditing={doc.toggleEditing}
          ready={doc.ready}
          setStructuredFields={doc.setStructuredFields}
        />
      }
    />
  );
}
