import { afterEach, beforeEach, expect, test } from "bun:test";
import { installFakeOpfs } from "./fakeOpfs";

let opfs: ReturnType<typeof installFakeOpfs>;
beforeEach(() => {
  opfs = installFakeOpfs();
});
afterEach(() => opfs.restore());

test("a file exists, empty, as soon as it is created", async () => {
  const { root } = opfs;
  await expect(root.getFileHandle("blob")).rejects.toThrow("File not found");
  const created = await root.getFileHandle("blob", { create: true });
  expect((await created.getFile()).size).toBe(0);

  const writable = await created.createWritable();
  await writable.write(new Uint8Array([1, 2]));
  expect((await created.getFile()).size).toBe(0);
  await writable.close();
  expect(root.files.get("blob")).toEqual(new Uint8Array([1, 2]));
  await root.getFileHandle("blob", { create: true });
  expect(root.files.get("blob")).toEqual(new Uint8Array([1, 2]));
});

test("files and directories can be removed once", async () => {
  const { root } = opfs;
  await root.getFileHandle("blob", { create: true });
  await root.getDirectoryHandle("blobs", { create: true });
  for (const name of ["blob", "blobs"]) {
    await root.removeEntry(name);
    await expect(root.removeEntry(name)).rejects.toThrow("Entry not found");
  }
});
