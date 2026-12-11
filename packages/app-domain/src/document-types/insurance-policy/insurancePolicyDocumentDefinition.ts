import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
  readStringFieldValues,
} from "../../utils/rustDocumentProjector";
import type { DocumentAttachmentSlot } from "../shared/documentAttachmentUtils";
import type { DocumentFieldOption } from "../shared/documentFieldOptions";
import type { VariantDocumentFieldDefinition } from "../shared/variantDocumentFieldModel";
import type { AppDocumentProjectorDefinition } from "../types";

export const INSURANCE_POLICY_DOCUMENT_KIND =
  "insurance_policy" satisfies StoredDocumentKind;

// The hard-coded policy types, in dropdown order. One kind covers every
// variant: they share most fields, and the type decides which extra fields
// (member and prescription details) the editor offers.
export const INSURANCE_POLICY_TYPE_OPTIONS: ReadonlyArray<DocumentFieldOption> =
  [
    { label: "Health", value: "health" },
    { label: "Dental", value: "dental" },
    { label: "Vision", value: "vision" },
    { label: "Auto", value: "auto" },
    { label: "Home", value: "home" },
    { label: "Renters", value: "renters" },
    { label: "Life", value: "life" },
    { label: "Other", value: "other" },
  ];

const MEMBER_PLAN_TYPES = ["health", "dental", "vision"] as const;
const PRESCRIPTION_PLAN_TYPES = ["health"] as const;

export const INSURANCE_POLICY_FIELDS = [
  { key: "insurer", label: "Insurer", placeholder: "Acme Mutual" },
  { key: "planName", label: "Plan Name", placeholder: "Gold PPO" },
  { key: "policyNumber", label: "Policy Number" },
  { key: "memberId", label: "Member ID", variants: MEMBER_PLAN_TYPES },
  {
    key: "groupNumber",
    label: "Group Number",
    variants: MEMBER_PLAN_TYPES,
  },
  { key: "rxBin", label: "Rx BIN", variants: PRESCRIPTION_PLAN_TYPES },
  { key: "rxPcn", label: "Rx PCN", variants: PRESCRIPTION_PLAN_TYPES },
  { key: "rxGroup", label: "Rx Group", variants: PRESCRIPTION_PLAN_TYPES },
  { key: "policyholder", label: "Policyholder" },
  { key: "insured", label: "Insured Person or Property" },
  { key: "effectiveDate", label: "Effective Date", type: "date" },
  { key: "expirationDate", label: "Expiration Date", type: "date" },
  { key: "agentName", label: "Agent or Contact" },
  { key: "agentPhone", label: "Agent Phone", type: "tel" },
] as const satisfies ReadonlyArray<VariantDocumentFieldDefinition>;

type InsurancePolicyFieldDefinition = (typeof INSURANCE_POLICY_FIELDS)[number];
type InsurancePolicyFieldKey = InsurancePolicyFieldDefinition["key"];

export type InsurancePolicyDocumentFields = Record<
  InsurancePolicyFieldKey | "policyType",
  string
>;

const INSURED_LABEL_BY_POLICY_TYPE: Readonly<Record<string, string>> = {
  auto: "Insured Vehicle",
  dental: "Covered Members",
  health: "Covered Members",
  home: "Insured Property",
  life: "Insured Person",
  renters: "Insured Property",
  vision: "Covered Members",
};

/** The label a field takes for the document's policy type. */
export function getInsurancePolicyFieldLabel(
  field: InsurancePolicyFieldDefinition,
  policyType: string,
): string {
  return field.key === "insured"
    ? (INSURED_LABEL_BY_POLICY_TYPE[policyType.trim()] ?? field.label)
    : field.label;
}

function mapInsurancePolicyFields(
  get: (key: string) => string,
): InsurancePolicyDocumentFields {
  return {
    agentName: get("agentName"),
    agentPhone: get("agentPhone"),
    effectiveDate: get("effectiveDate"),
    expirationDate: get("expirationDate"),
    groupNumber: get("groupNumber"),
    insured: get("insured"),
    insurer: get("insurer"),
    memberId: get("memberId"),
    planName: get("planName"),
    policyNumber: get("policyNumber"),
    policyType: get("policyType"),
    policyholder: get("policyholder"),
    rxBin: get("rxBin"),
    rxGroup: get("rxGroup"),
    rxPcn: get("rxPcn"),
  };
}

export function readInsurancePolicyFields(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<InsurancePolicyDocumentFields> {
  return readProjectedFieldsWithRust(
    INSURANCE_POLICY_DOCUMENT_KIND,
    source,
    mapInsurancePolicyFields,
  );
}

export function readInsurancePolicyFieldValues(
  source: Readonly<Record<string, unknown>>,
): InsurancePolicyDocumentFields {
  return readStringFieldValues(source, mapInsurancePolicyFields);
}

const untitledTitle = "Untitled insurance policy";

export const INSURANCE_POLICY_SLOTS: ReadonlyArray<DocumentAttachmentSlot> = [
  { label: "Card Front", slotId: "card-front" },
  { label: "Card Back", slotId: "card-back" },
  {
    accept: "image-or-pdf",
    itemLabel: "Policy Document",
    label: "Policy Documents",
    multiple: true,
    slotId: "policy-documents",
  },
];

export const insurancePolicyDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Insurance Policy",
    extractCalendarItems: extractDocumentCalendarWithRust,
    kind: INSURANCE_POLICY_DOCUMENT_KIND,
    label: "insurance policy",
    project: projectDocumentWithRust,
    searchAliases: ["policies"],
    untitledTitle,
  };
