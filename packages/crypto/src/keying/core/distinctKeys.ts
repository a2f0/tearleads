import { bytesToHex } from "../../primitives/hex";
import { sameBytes } from "../../primitives/sameBytes";
import { AES_256_KEY_BYTES } from "../../primitives/symmetric";
import { throwVerification } from "./shared";

/** Holds the two keys a predecessor bridge joins to 32 bytes each, and apart. */
export function assertDistinctBridgeKeys(
  label: string,
  predecessorKey: Uint8Array,
  successorKey: Uint8Array,
): void {
  if (
    predecessorKey.byteLength !== AES_256_KEY_BYTES ||
    successorKey.byteLength !== AES_256_KEY_BYTES
  ) {
    throwVerification("invalid_shape", `${label} keys must be 32 bytes`);
  }
  if (sameBytes(predecessorKey, successorKey)) {
    throwVerification(
      "key_epoch_reuse",
      `${label} must use distinct key material`,
    );
  }
}

/**
 * Answers whether a key's material or its name came before, counting from the
 * key a keyring is sealed under, and remembers each key it is asked about.
 */
export function createKeyReuseCheck(
  sealingKey: Uint8Array,
  sealingKeyName: string,
): (keyMaterial: Uint8Array, name: string) => boolean {
  const materials = new Set([bytesToHex(sealingKey)]);
  const names = new Set([sealingKeyName]);
  return (keyMaterial, name) => {
    const materialHex = bytesToHex(keyMaterial);
    const reused = materials.has(materialHex) || names.has(name);
    materials.add(materialHex);
    names.add(name);
    return reused;
  };
}
