import {
  normalizeDocumentAccessEventBody,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";

export {
  readRecordNullableString,
  readRecordString,
  readRequiredRecordValue,
} from "../shared/recordReaders";

import type {
  AccessEvent,
  AccessManifest,
  ContainerKekRecipientTarget,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  DocumentLinkAccessEventBody,
  DocumentUnlinkAccessEventBody,
} from "@tearleads/crypto";
import { readCanonicalRecord } from "../keying/canonicalJson";
import {
  readRecordNullableString,
  readRecordPositiveInteger,
  readRecordString,
  readRequiredRecordValue,
  readStringArray,
} from "../shared/recordReaders";
import { readKeyingVerificationShape } from "./error";

function isAccessEventType(value: unknown): value is AccessEvent["eventType"] {
  return (
    value === "attachment.bind" ||
    value === "attachment.detach" ||
    value === "container.create" ||
    value === "container.grant" ||
    value === "container.move" ||
    value === "container.rekey" ||
    value === "container.recite" ||
    value === "container.revoke" ||
    value === "document.link" ||
    value === "document.purge" ||
    value === "document.unlink"
  );
}

function isAccessObjectKind(
  value: unknown,
): value is AccessEvent["objectKind"] {
  return value === "blob" || value === "container" || value === "document";
}

function isRecipientKind(
  value: unknown,
): value is ContainerKekRecipientTarget["recipientKind"] {
  return value === "container" || value === "group" || value === "user";
}

export function readAccessEvent(value: unknown, label: string): AccessEvent {
  return readKeyingVerificationShape(() => readAccessEventShape(value, label));
}

function readAccessEventShape(value: unknown, label: string): AccessEvent {
  const record = readCanonicalRecord(value, label);
  const eventType = readRequiredRecordValue(record, "eventType", label);
  const objectKind = readRequiredRecordValue(record, "objectKind", label);
  if (!isAccessEventType(eventType)) {
    throw new Error(`${label}.eventType is invalid`);
  }
  if (!isAccessObjectKind(objectKind)) {
    throw new Error(`${label}.objectKind is invalid`);
  }
  if (readRecordPositiveInteger(record, "version", label) !== 1) {
    throw new Error(`${label}.version must be 1`);
  }

  return {
    version: 1,
    eventId: readRecordString(record, "eventId", label),
    eventType,
    objectKind,
    objectId: readRecordString(record, "objectId", label),
    organizationId: readRecordString(record, "organizationId", label),
    previousManifestHash: readRecordNullableString(
      record,
      "previousManifestHash",
      label,
    ),
    dependencyManifestHashes: readStringArray(
      readRequiredRecordValue(record, "dependencyManifestHashes", label),
      `${label}.dependencyManifestHashes`,
    ),
    bodyHash: readRecordString(record, "bodyHash", label),
    signerUserId: readRecordString(record, "signerUserId", label),
    signerDeviceId: readRecordString(record, "signerDeviceId", label),
    signerKeyFingerprint: readRecordString(
      record,
      "signerKeyFingerprint",
      label,
    ),
    signedAt: readRecordString(record, "signedAt", label),
    signature: readRecordString(record, "signature", label),
  };
}

export function readAccessManifest(
  value: unknown,
  label: string,
): AccessManifest {
  return readKeyingVerificationShape(() =>
    readAccessManifestShape(value, label),
  );
}

function readReferencedPrincipalHeads(
  value: unknown,
  label: string,
): AccessManifest["referencedPrincipalHeads"] {
  if (!Array.isArray(value)) {
    throw new Error(`${label}.referencedPrincipalHeads must be an array`);
  }
  return value.map((head, index) => {
    const headLabel = `${label}.referencedPrincipalHeads[${index}]`;
    const headRecord = readCanonicalRecord(head, headLabel);
    const principalType = readRequiredRecordValue(
      headRecord,
      "principalType",
      headLabel,
    );
    if (principalType !== "group" && principalType !== "organization") {
      throw new Error(`${headLabel}.principalType is invalid`);
    }
    return {
      principalType,
      principalId: readRecordString(headRecord, "principalId", headLabel),
      version: readRecordPositiveInteger(headRecord, "version", headLabel),
      keyEpoch: readRecordPositiveInteger(headRecord, "keyEpoch", headLabel),
      stateHash: readRecordString(headRecord, "stateHash", headLabel),
      keyFingerprint: readRecordString(headRecord, "keyFingerprint", headLabel),
    };
  });
}

function readReferencedUserDeviceHeads(
  value: unknown,
  label: string,
): AccessManifest["referencedUserDeviceHeads"] {
  if (!Array.isArray(value)) {
    throw new Error(`${label}.referencedUserDeviceHeads must be an array`);
  }
  return value.map((head, index) => {
    const headLabel = `${label}.referencedUserDeviceHeads[${index}]`;
    const headRecord = readCanonicalRecord(head, headLabel);
    return {
      userId: readRecordString(headRecord, "userId", headLabel),
      userDeviceStateHash: readRecordString(
        headRecord,
        "userDeviceStateHash",
        headLabel,
      ),
      userKeyEpoch: readRecordPositiveInteger(
        headRecord,
        "userKeyEpoch",
        headLabel,
      ),
      keyFingerprint: readRecordString(headRecord, "keyFingerprint", headLabel),
    };
  });
}

function readAccessManifestShape(
  value: unknown,
  label: string,
): AccessManifest {
  const record = readCanonicalRecord(value, label);
  const objectKind = readRequiredRecordValue(record, "objectKind", label);
  if (!isAccessObjectKind(objectKind)) {
    throw new Error(`${label}.objectKind is invalid`);
  }
  if (readRecordPositiveInteger(record, "version", label) !== 1) {
    throw new Error(`${label}.version must be 1`);
  }
  const referencedPrincipalHeads = readReferencedPrincipalHeads(
    readRequiredRecordValue(record, "referencedPrincipalHeads", label),
    label,
  );
  const referencedUserDeviceHeads = readReferencedUserDeviceHeads(
    readRequiredRecordValue(record, "referencedUserDeviceHeads", label),
    label,
  );

  return {
    version: 1,
    objectKind,
    objectId: readRecordString(record, "objectId", label),
    organizationId: readRecordString(record, "organizationId", label),
    epoch: readRecordPositiveInteger(record, "epoch", label),
    previousManifestHash: readRecordNullableString(
      record,
      "previousManifestHash",
      label,
    ),
    eventHash: readRecordString(record, "eventHash", label),
    structuralHash: readRecordString(record, "structuralHash", label),
    grantRoot: readRecordString(record, "grantRoot", label),
    referencedPrincipalHeads,
    referencedUserDeviceHeads,
    keyTargetHash: readRecordString(record, "keyTargetHash", label),
  };
}

export function readContainerKeyEpoch(
  value: unknown,
  label: string,
): ContainerKeyEpoch {
  return readKeyingVerificationShape(() => {
    const record = readCanonicalRecord(value, label);

    return {
      id: readRecordString(record, "id", label),
      containerId: readRecordString(record, "containerId", label),
      keyEpoch: readRecordPositiveInteger(record, "keyEpoch", label),
      accessManifestHash: readRecordString(record, "accessManifestHash", label),
      parentContainerKeyEpochId: readRecordNullableString(
        record,
        "parentContainerKeyEpochId",
        label,
      ),
      createdByEventHash: readRecordString(record, "createdByEventHash", label),
      createdByManifestHash: readRecordString(
        record,
        "createdByManifestHash",
        label,
      ),
    };
  });
}

export function readContainerKeyWrap(
  value: unknown,
  label: string,
): ContainerKeyWrap {
  return readKeyingVerificationShape(() => {
    const record = readCanonicalRecord(value, label);
    const recipientKind = readRequiredRecordValue(
      record,
      "recipientKind",
      label,
    );
    if (!isRecipientKind(recipientKind)) {
      throw new Error(`${label}.recipientKind is invalid`);
    }

    return {
      containerKeyEpochId: readRecordString(
        record,
        "containerKeyEpochId",
        label,
      ),
      recipientKind,
      recipientId: readRecordString(record, "recipientId", label),
      recipientKeyEpochId: readRecordString(
        record,
        "recipientKeyEpochId",
        label,
      ),
      recipientKeyFingerprint: readRecordString(
        record,
        "recipientKeyFingerprint",
        label,
      ),
      kemCipherText: readRecordString(record, "kemCipherText", label),
      wrappedKey: readRecordString(record, "wrappedKey", label),
      wrapManifestHash: readRecordString(record, "wrapManifestHash", label),
    };
  });
}

export function readContainerKekRecipientTarget(
  value: unknown,
  label: string,
): ContainerKekRecipientTarget {
  return readKeyingVerificationShape(() => {
    const record = readCanonicalRecord(value, label);
    const recipientKind = readRequiredRecordValue(
      record,
      "recipientKind",
      label,
    );
    if (!isRecipientKind(recipientKind)) {
      throw new Error(`${label}.recipientKind is invalid`);
    }

    return {
      recipientKind,
      recipientId: readRecordString(record, "recipientId", label),
      recipientKeyEpochId: readRecordString(
        record,
        "recipientKeyEpochId",
        label,
      ),
      recipientKeyFingerprint: readRecordString(
        record,
        "recipientKeyFingerprint",
        label,
      ),
    };
  });
}

export function readDocumentAccessEventBody(
  value: unknown,
  label: string,
): DocumentLinkAccessEventBody | DocumentUnlinkAccessEventBody {
  return readKeyingVerificationShape(() =>
    normalizeDocumentAccessEventBody(readKeyingCanonicalJson(value, label)),
  );
}
