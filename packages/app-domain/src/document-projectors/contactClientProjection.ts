import type { DocumentClientProjectionDefinition } from "@tearleads/client-sdk";
import { extractContactProjectionWithRust } from "../utils/rustDocumentProjector";
import { contactProjection } from "./contactProjectionSchema";
import { createDocumentSqlProjection } from "./createDocumentSqlProjection";

export const contactClientProjection: DocumentClientProjectionDefinition =
  createDocumentSqlProjection(
    contactProjection,
    (input) => {
      const projected = extractContactProjectionWithRust(
        input.structuredFields,
      );
      return {
        localId: input.localId,
        documentId: input.documentId,
        containerId: input.containerId,
        firstName: projected.firstName,
        lastName: projected.lastName,
        nickname: projected.nickname,
        birthday: projected.birthday,
        userId: projected.userId,
        encapsulationPublicKey: projected.encapsulationPublicKey,
        isSelf: projected.isSelf ? 1 : 0,
        updatedAt: input.updatedAt,
      };
    },
    {
      requiredColumns: [contactProjection.birthday.name],
    },
  );
