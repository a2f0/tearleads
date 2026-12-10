import { beforeAll, describe, expect, test } from "bun:test";
import {
  Consts,
  type Int64,
  KdbxCredentials,
  Kdbx as KdbxDatabase,
  ProtectedValue,
} from "kdbxweb";
import { installArgon2 } from "./argon2";
import type {
  KeepassDatabase,
  KeepassEntry,
  KeepassOutputEntry,
  KeepassOutputGroup,
} from "./keepassModel";
import { KeepassReadError, readKeepassDatabase } from "./readKeepassDatabase";
import {
  KEEPASS_WRITE_KDF,
  writeKeepassDatabase,
} from "./writeKeepassDatabase";

const PASSWORD = "correct horse";
const KEPT_ID = "q2s4zG3gS0mvn9Zf8nA4bA==";
const ROOT_ID = "AAECAwQFBgcICQoLDA0ODw==";
const EMAIL_ID = "EBESExQVFhcYGRobHB0eHw==";

function outputEntry(
  title: string,
  extra: Partial<KeepassOutputEntry> = {},
): KeepassOutputEntry {
  return {
    createdAt: null,
    customFields: [],
    expiresAt: null,
    notes: "",
    password: "",
    tags: [],
    title,
    url: "",
    username: "",
    ...extra,
  };
}

const mail = outputEntry("Mail", {
  createdAt: "2024-01-02T03:04:05.000Z",
  customFields: [
    { name: "otp", protected: true, value: "otpauth://totp/x?secret=ABC" },
    { name: "Account number", protected: false, value: "12-34" },
  ],
  expiresAt: "2027-03-04T23:59:59.000Z",
  id: KEPT_ID,
  notes: "line one\nline two",
  password: "s3cret-Ω",
  tags: ["work", "mail"],
  url: "https://mail.example.com",
  username: "alice",
});

const tree: KeepassOutputGroup = {
  entries: [outputEntry("Bank", { password: "rootpw" })],
  groups: [
    {
      entries: [
        mail,
        // The same UUID again, and IDs that are not UUIDs, get new ones.
        outputEntry("Mail copy", { id: KEPT_ID }),
        outputEntry("Not base64", { id: "not a uuid!" }),
        outputEntry("Too short", { id: "AAAA" }),
        outputEntry("Empty", { id: "AAAAAAAAAAAAAAAAAAAAAA==" }),
        outputEntry("Fields", {
          customFields: [
            { name: "Password", protected: true, value: "shadow" },
            { name: "PIN", protected: true, value: "1" },
            { name: "PIN", protected: false, value: "2" },
            { name: " ", protected: false, value: "blank" },
            { name: "", protected: false, value: "empty" },
          ],
        }),
      ],
      // A UUID an entry already kept gets a new one.
      groups: [{ entries: [], groups: [], id: KEPT_ID, name: "Work" }],
      id: EMAIL_ID,
      name: "Email",
    },
  ],
  id: ROOT_ID,
  name: "Family Vault",
};

let bytes: Uint8Array;
let read: KeepassDatabase;
let writtenFrom: number;
let writtenTo: number;

function entryTitled(title: string): KeepassEntry {
  const all = [...read.root.entries, ...(read.root.groups[0]?.entries ?? [])];
  const entry = all.find((candidate) => candidate.title === title);
  if (!entry) throw new Error(`No entry ${title}`);
  return entry;
}

beforeAll(async () => {
  writtenFrom = Date.now();
  bytes = await writeKeepassDatabase(tree, {
    name: "Family Vault",
    password: PASSWORD,
  });
  writtenTo = Date.now();
  read = await readKeepassDatabase(bytes, { password: PASSWORD });
});

describe("writeKeepassDatabase", () => {
  test("writes groups and entries that read back unchanged", () => {
    expect(read.name).toBe("Family Vault");
    expect(read.skipped).toEqual({ recycledEntries: 0, recycledGroups: 0 });
    expect(read.root.name).toBe("Family Vault");
    expect(read.root.entries.map(({ title }) => title)).toEqual(["Bank"]);
    expect(read.root.groups.map(({ name }) => name)).toEqual(["Email"]);
    expect(read.root.groups[0]?.groups.map(({ name }) => name)).toEqual([
      "Work",
    ]);
    const { modifiedAt, ...written } = entryTitled("Mail");
    expect(written).toEqual({
      attachments: [],
      createdAt: "2024-01-02T03:04:05.000Z",
      customFields: mail.customFields,
      expiresAt: "2027-03-04T23:59:59.000Z",
      historyCount: 0,
      id: KEPT_ID,
      notes: "line one\nline two",
      password: "s3cret-Ω",
      tags: ["work", "mail"],
      title: "Mail",
      url: "https://mail.example.com",
      username: "alice",
    });
    // Stamped as modified when written, to the second KeePass keeps.
    const modified = Date.parse(modifiedAt ?? "");
    expect(modified).toBeGreaterThanOrEqual(writtenFrom - 1000);
    expect(modified).toBeLessThanOrEqual(writtenTo);
    const bank = entryTitled("Bank");
    expect(bank.expiresAt).toBeNull();
    expect(Date.parse(bank.createdAt ?? "")).toBeGreaterThanOrEqual(
      writtenFrom - 1000,
    );
  });

  test("keeps a UUID once, and gives every other group and entry a new one", () => {
    expect(read.root.id).toBe(ROOT_ID);
    expect(read.root.groups[0]?.id).toBe(EMAIL_ID);
    const ids = [
      read.root.groups[0]?.groups[0]?.id ?? "",
      ...["Bank", "Mail copy", "Not base64", "Too short", "Empty"].map(
        (title) => entryTitled(title).id,
      ),
    ];
    for (const id of ids) {
      expect(id).not.toBe(KEPT_ID);
      expect(id).not.toBe("AAAAAAAAAAAAAAAAAAAAAA==");
      expect(Buffer.from(id, "base64")).toHaveLength(16);
    }
    expect(new Set([...ids, ROOT_ID, EMAIL_ID, KEPT_ID]).size).toBe(
      ids.length + 3,
    );
  });

  test("renames a custom field a standard or earlier field has, or a blank one", () => {
    const fields = entryTitled("Fields");
    expect(fields.password).toBe("");
    expect(fields.customFields).toEqual([
      { name: "Password (2)", protected: true, value: "shadow" },
      { name: "PIN", protected: true, value: "1" },
      { name: "PIN (2)", protected: false, value: "2" },
      { name: "Untitled attribute", protected: false, value: "blank" },
      { name: "Untitled attribute (2)", protected: false, value: "empty" },
    ]);
  });

  test("encrypts with Argon2id at KeePassXC's strength, the password protected", async () => {
    installArgon2();
    const database = await KdbxDatabase.load(
      bytes.slice().buffer,
      new KdbxCredentials(ProtectedValue.fromString(PASSWORD)),
    );
    const { header, meta } = database;
    // No recycle bin yet, and no reference to a group that is not there.
    expect(meta.recycleBinUuid).toBeUndefined();
    expect(meta.lastSelectedGroup?.id).toBe(ROOT_ID);
    expect(meta.lastTopVisibleGroup?.id).toBe(ROOT_ID);
    expect(header.versionMajor).toBe(4);
    expect(header.dataCipherUuid?.toString()).toBe(Consts.CipherId.Aes);
    const parameters = header.kdfParameters;
    const number = (key: string) => {
      const value = parameters?.get(key);
      return typeof value === "number" ? value : (value as Int64).value;
    };
    expect(
      Buffer.from(parameters?.get("$UUID") as ArrayBuffer).toString("base64"),
    ).toBe(Consts.KdfId.Argon2id);
    expect(number("M")).toBe(KEEPASS_WRITE_KDF.memoryBytes);
    expect(number("I")).toBe(KEEPASS_WRITE_KDF.iterations);
    expect(number("P")).toBe(KEEPASS_WRITE_KDF.parallelism);
    const bank = database.getDefaultGroup().entries[0];
    expect(bank?.fields.get("Password")).toBeInstanceOf(ProtectedValue);
    expect(bank?.fields.get("UserName")).toBe("");
    // Moved when created, so merging it leaves it in the group it has.
    const mailTimes = database.getDefaultGroup().groups[0]?.entries[0]?.times;
    expect(mailTimes?.locationChanged?.toISOString()).toBe(
      "2024-01-02T03:04:05.000Z",
    );
  });

  test("opens only with its password, and needs one", async () => {
    const error = await readKeepassDatabase(bytes, {
      password: "wrong",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KeepassReadError);
    expect((error as KeepassReadError).code).toBe("wrong-key");
    await expect(
      writeKeepassDatabase(tree, { name: "", password: "" }),
    ).rejects.toThrow("A master password is required.");
  });

  test("refuses an expiry that is not a time, rather than drop it", async () => {
    const root: KeepassOutputGroup = {
      entries: [outputEntry("Bank", { expiresAt: "next spring" })],
      groups: [],
      name: "Vault",
    };
    await expect(
      writeKeepassDatabase(root, { name: "Vault", password: PASSWORD }),
    ).rejects.toThrow(
      'The entry "Bank" expires at "next spring", which is not a time.',
    );
  });
});
