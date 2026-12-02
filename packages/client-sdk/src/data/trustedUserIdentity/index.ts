export { UnverifiedUserIdentityError } from "./admission";
export { createApiUserIdentitySource } from "./apiAdapter";
export { parseIdentityLink } from "./identityLink";
export { loadPinnedUserIdentity } from "./pinnedIdentity";
export { requireTrustedUserIdentityResolver } from "./requiredResolver";
export { createTrustedUserIdentityService } from "./service";
export { resolveIdentityTrustDomain } from "./trustDomain";
export type {
  LocalUserIdentityCandidate,
  StagedUserIdentityOptions,
  StagedUserIdentityResolver,
  TrustedUserIdentity,
  TrustedUserIdentityResolver,
  TrustedUserIdentityService,
} from "./types";
export {
  eraseRemovedUserDeviceEnrollment,
  loadUserDeviceEnrollment,
  mayReplaceUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  type UserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "./userDeviceEnrollmentStore";
export { validateUserIdentityKeys } from "./validation";
