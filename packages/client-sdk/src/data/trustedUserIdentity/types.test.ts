import { expect, test } from "bun:test";
import {
  brandTrustedUserIdentity,
  isTrustedUserIdentity,
  type ValidatedUserIdentityCandidate,
} from "./types";

function makeCandidate(): ValidatedUserIdentityCandidate {
  return {
    encapsulationKeyFingerprint: "e".repeat(64),
    encapsulationPublicKey: new Uint8Array([10, 20, 30, 40]),
    identityTrustDomain: "https://api.example.test/v1",
    signingKeyFingerprint: "a".repeat(64),
    signingPublicKey: new Uint8Array([1, 2, 3, 4]),
    userId: "11111111-1111-4111-8111-111111111111",
  };
}

test("branded identity rejects spread, assign, prototype, descriptor, symbol, and proxy clones", () => {
  const trusted = brandTrustedUserIdentity(makeCandidate());
  expect(isTrustedUserIdentity(trusted)).toBe(true);

  const spread = { ...trusted, userId: "22222222-2222-4222-8222-222222222222" };
  expect(isTrustedUserIdentity(spread)).toBe(false);
  expect(Object.getOwnPropertySymbols(spread)).toEqual([]);

  const assigned = Object.assign({}, trusted);
  expect(isTrustedUserIdentity(assigned)).toBe(false);
  expect(Object.getOwnPropertySymbols(assigned)).toEqual([]);

  const derived = Object.create(trusted);
  expect(isTrustedUserIdentity(derived)).toBe(false);

  const descriptorClone = Object.defineProperties(
    {},
    Object.getOwnPropertyDescriptors(trusted),
  );
  expect(isTrustedUserIdentity(descriptorClone)).toBe(false);

  const symbolClone: Record<PropertyKey, unknown> = { ...trusted };
  for (const symbol of Object.getOwnPropertySymbols(trusted)) {
    Object.defineProperty(symbolClone, symbol, {
      configurable: false,
      enumerable: false,
      value: Reflect.get(trusted, symbol),
      writable: false,
    });
  }
  expect(isTrustedUserIdentity(symbolClone)).toBe(false);

  const proxied = new Proxy(trusted, {});
  expect(isTrustedUserIdentity(proxied)).toBe(false);

  const symbols = Object.getOwnPropertySymbols(trusted);
  expect(symbols.length).toBe(1);
  const brandSymbol = symbols[0];
  expect(brandSymbol).toBeDefined();
  if (brandSymbol) {
    expect(Object.getOwnPropertyDescriptor(trusted, brandSymbol)).toEqual({
      configurable: false,
      enumerable: false,
      value: true,
      writable: false,
    });
  }
});

test("branded identity is frozen and omits extraneous input properties", () => {
  const candidate = {
    ...makeCandidate(),
    extraField: "unexpected",
  } as ValidatedUserIdentityCandidate & { extraField: string };
  const trusted = brandTrustedUserIdentity(candidate);

  expect(Object.isFrozen(trusted)).toBe(true);
  expect(Object.keys(trusted).sort()).toEqual([
    "encapsulationKeyFingerprint",
    "encapsulationPublicKey",
    "identityTrustDomain",
    "signingKeyFingerprint",
    "signingPublicKey",
    "userId",
  ]);
  expect("extraField" in trusted).toBe(false);

  expect(() => {
    (trusted as { userId: string }).userId = "tampered";
  }).toThrow(TypeError);
  expect(() => {
    (trusted as { signingPublicKey: Uint8Array }).signingPublicKey =
      new Uint8Array([9, 9, 9, 9]);
  }).toThrow(TypeError);
  expect(() => {
    (trusted as { injected?: boolean }).injected = true;
  }).toThrow(TypeError);
  expect(trusted.userId).toBe("11111111-1111-4111-8111-111111111111");
});

test("branded identity isolates key bytes from input mutation, caller mutation, and buffer transfer", () => {
  const backing = new Uint8Array([99, 1, 2, 3, 4, 99, 10, 20, 30, 40, 99]);
  const inputSigning = backing.subarray(1, 5);
  const inputEncapsulation = backing.subarray(6, 10);
  const trusted = brandTrustedUserIdentity({
    ...makeCandidate(),
    encapsulationPublicKey: inputEncapsulation,
    signingPublicKey: inputSigning,
  });

  // Mutating input buffers after branding cannot affect the identity.
  inputSigning.fill(0xff);
  inputEncapsulation.fill(0xee);
  expect(trusted.signingPublicKey).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(trusted.encapsulationPublicKey).toEqual(
    new Uint8Array([10, 20, 30, 40]),
  );

  // Returned views do not expose unrelated bytes from a larger backing buffer.
  const signingRead = trusted.signingPublicKey;
  const encapsulationRead = trusted.encapsulationPublicKey;
  expect(signingRead.buffer.byteLength).toBe(4);
  expect(encapsulationRead.buffer.byteLength).toBe(4);
  expect(signingRead).not.toBe(trusted.signingPublicKey);
  expect(encapsulationRead).not.toBe(trusted.encapsulationPublicKey);

  // Mutating returned arrays cannot corrupt later reads.
  signingRead[0] = 0xab;
  encapsulationRead[0] = 0xcd;
  expect(trusted.signingPublicKey).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(trusted.encapsulationPublicKey).toEqual(
    new Uint8Array([10, 20, 30, 40]),
  );

  // Detaching a returned ArrayBuffer cannot corrupt later reads.
  const transferableSigning = trusted.signingPublicKey;
  const transferableEncapsulation = trusted.encapsulationPublicKey;
  structuredClone(transferableSigning, {
    transfer: [transferableSigning.buffer],
  });
  structuredClone(transferableEncapsulation, {
    transfer: [transferableEncapsulation.buffer],
  });
  expect(transferableSigning.byteLength).toBe(0);
  expect(transferableEncapsulation.byteLength).toBe(0);
  expect(trusted.signingPublicKey).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(trusted.encapsulationPublicKey).toEqual(
    new Uint8Array([10, 20, 30, 40]),
  );
});
