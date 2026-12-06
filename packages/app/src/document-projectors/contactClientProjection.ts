import type { DocumentClientProjectionDefinition } from "@tearleads/client-sdk";
import { readContactFieldsFromRecord } from "../document-types/contact/contactDocumentDefinition";
import {
  isTruthyStructuredField,
  nullableField,
} from "../document-types/shared/documentFieldUtils";
import { contactProjection } from "./contactProjectionSchema";
import { createDocumentSqlProjection } from "./createDocumentSqlProjection";

export { contactProjection };

export const contactClientProjection: DocumentClientProjectionDefinition =
  createDocumentSqlProjection(
    contactProjection,
    (input) => {
      const fields = readContactFieldsFromRecord(input.structuredFields).fields;
      return {
        localId: input.localId,
        documentId: input.documentId,
        containerId: input.containerId,
        firstName: fields.firstName,
        lastName: fields.lastName,
        nickname: fields.nickname,
        birthday: fields.birthday,
        userId: nullableField(fields.userId),
        encapsulationPublicKey: nullableField(fields.encapsulationPublicKey),
        isSelf: isTruthyStructuredField(fields.isSelf) ? 1 : 0,
        updatedAt: input.updatedAt,
      };
    },
    {
      requiredColumns: [contactProjection.birthday.name],
    },
  );
