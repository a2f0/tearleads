import { expect, test } from "bun:test";
import {
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeContainerAccessLevel,
  normalizeContainerGrantSubjectType,
  normalizeContentObjectKind,
  normalizeContentRecordEncryptionSuite,
  normalizeKekRecipientKind,
  normalizeManagedPrincipalKind,
} from "./shared";
import { expectThrowsVerification } from "./verificationError.testFixtures";

type NameReader = (value: unknown, label: string) => string;

const READERS: readonly (readonly [string, NameReader, readonly string[]])[] = [
  [
    "eventType",
    normalizeAccessEventType,
    [
      "attachment.bind",
      "attachment.detach",
      "container.create",
      "container.delete",
      "container.grant",
      "container.move",
      "container.recite",
      "container.rekey",
      "container.revoke",
      "document.link",
      "document.purge",
      "document.unlink",
    ],
  ],
  ["objectKind", normalizeAccessObjectKind, ["blob", "container", "document"]],
  ["principalType", normalizeManagedPrincipalKind, ["group", "organization"]],
  ["recipientKind", normalizeKekRecipientKind, ["container", "group", "user"]],
  ["objectKind", normalizeContentObjectKind, ["blob", "document"]],
  [
    "encryptionSuite",
    normalizeContentRecordEncryptionSuite,
    ["aes-256-gcm-hkdf-sha256-record-key"],
  ],
  ["accessLevel", normalizeContainerAccessLevel, ["admin", "read", "write"]],
  ["subjectType", normalizeContainerGrantSubjectType, ["group", "user"]],
];
const NAMES = new Set(READERS.flatMap(([, , names]) => names));

test.each(READERS)("a %s is one of its own names", (field, read, names) => {
  for (const name of names) {
    expect(read(name, "thing")).toBe(name);
  }
  const others = [...NAMES].filter((name) => !names.includes(name));
  for (const value of [...others, "", "toString", null, undefined, 0]) {
    expectThrowsVerification(
      () => read(value, "thing"),
      "invalid_domain",
      `thing.${field} is unsupported`,
    );
  }
});
