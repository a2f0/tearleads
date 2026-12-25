import type { EngineIdentityKeys } from "@tearleads/client-sdk";

async function refuse(): Promise<never> {
  throw new Error("This host cannot create or restore identity keys.");
}

/** For a host that gives the app no engine to create or derive keys with. */
export const NO_IDENTITY_KEYS: EngineIdentityKeys = {
  checkPackage: refuse,
  create: refuse,
  derive: refuse,
  derivePublic: refuse,
};
