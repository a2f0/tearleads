export { UnverifiedUserIdentityError } from "./admission";

export {
  createUserDeviceChainResolver,
  resolveCurrentUserEncryptionTarget,
  resolveUserEncryptionTargetForReference,
  resolveUserEncryptionTargetFromProgress,
} from "./deviceSigners";

export { requireTrustedUserIdentityResolver } from "./requiredResolver";

export type {
  DeviceSignerResolver,
  StagedUserIdentityOptions,
  StagedUserIdentityResolver,
  TrustedUserIdentity,
  TrustedUserIdentityResolver,
  UserDeviceChainResolver,
  UserEncryptionKeyTarget,
  ValidatedUserIdentityCandidate,
} from "./types";
