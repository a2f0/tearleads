import type { CreditCardDocumentFields } from "@tearleads/app-domain/document-types/credit-card/creditCardDocument";
import { useEffect, useId, useState } from "react";
import { DocumentSecretActions } from "../shared/DocumentSecretActions";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "../shared/structured/StructuredDocument";
import type { StructuredDocumentFieldsProps } from "../shared/structured/StructuredInputFields";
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
          span: "wide",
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

function CreditCardEditFields(
  params: StructuredDocumentFieldsProps<CreditCardDocumentFields>,
) {
  const { disabled, fields, onChange, ready } = params;
  const id = useId();
  const reveal = useCreditCardEditReveal(
    fields.cardNumber,
    ready,
    (cardNumber) => onChange({ cardNumber }),
  );

  return (
    <StructuredDocumentFields>
      <CreditCardTextField
        disabled={disabled}
        inputId={`${id}-issuer`}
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
        inputId={`${id}-cardNumber`}
        inputLabel="Credit card number"
        isRevealed={reveal.isCardNumberRevealed}
        label="Card Number"
        onChange={reveal.onCardNumberChange}
        onToggle={reveal.toggleCardNumber}
        placeholder="4111 1111 1111 1111"
        ready={ready}
        revealLabel={CREDIT_CARD_NUMBER_REVEAL_LABEL}
        span="wide"
        value={fields.cardNumber}
      />
      <CreditCardTextField
        autoComplete="cc-name"
        disabled={disabled}
        inputId={`${id}-nameOnCard`}
        inputLabel="Name on card"
        label="Name on Card"
        onChange={(nameOnCard) => onChange({ nameOnCard })}
        placeholder="Ada Lovelace"
        ready={ready}
        value={fields.nameOnCard}
      />
      <StructuredDocumentField
        inputId={`${id}-expirationDate`}
        label="Expiration Date"
      >
        <input
          id={`${id}-expirationDate`}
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
        inputId={`${id}-cvvCode`}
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

export function CreditCardFields(
  params: StructuredDocumentFieldsProps<CreditCardDocumentFields>,
) {
  return params.isEditing ? (
    <CreditCardEditFields {...params} />
  ) : (
    <CreditCardReadFields fields={params.fields} />
  );
}
