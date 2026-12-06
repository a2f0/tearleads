import { describeSchema } from "../jsonSchemaAnnotations";
import {
  TwoFactorConfirmationRequestSchema,
  TwoFactorEnableRequestSchema,
  TwoFactorLoginCodeSchema,
  TwoFactorSetupRequestSchema,
  UpdateOrganizationRosterTwoFactorRequestSchema,
} from "../request";
import {
  OrganizationTwoFactorRequiredResponseSchema,
  TwoFactorEnableResponseSchema,
  TwoFactorErrorResponseSchema,
  TwoFactorRecoveryCodesResponseSchema,
  TwoFactorRootKeyRequiredResponseSchema,
  TwoFactorSetupResponseSchema,
  TwoFactorStatusResponseSchema,
} from "../response";

describeSchema(
  TwoFactorLoginCodeSchema,
  "A second factor sent with sign-in by an identity that has two-factor on.",
  {
    code: "The authenticator's current six-digit code, or an unused recovery code.",
    method:
      "`totp` for an authenticator code, `recovery_code` for a recovery code.",
    rememberDevice:
      "True to receive a device token, so this device's sign-ins need no code for thirty days.",
    singleUseDeviceToken:
      "Optional. When `rememberDevice` is false, true requests a single-use 60-second token for an immediate device-key recovery handoff.",
  },
);

describeSchema(
  TwoFactorSetupRequestSchema,
  "Proves possession of the identity's root signing key before starting authenticator setup.",
  {
    rootSignature:
      "Canonical base64 ML-DSA-87 signature from the identity's root signing key over `tearleads.auth.two-factor-setup.v1` for a fresh `POST /auth/challenge` issued for the root fingerprint.",
  },
);

describeSchema(
  TwoFactorEnableRequestSchema,
  "Confirms a pending authenticator with its current code and root-key proof, turning two-factor on.",
  {
    code: "The authenticator's current six-digit code.",
    rememberDevice:
      "True to also receive a device token for this device's later sign-ins.",
    rootSignature:
      "Canonical base64 ML-DSA-87 signature from the identity's root signing key over `tearleads.auth.two-factor-enable.v1` binding `setupChallenge`.",
    setupChallenge:
      "The `setupChallenge` returned by `POST /auth/two-factor/setup` that `rootSignature` binds.",
  },
);

describeSchema(
  TwoFactorConfirmationRequestSchema,
  "Proves the second factor again before turning it off or replacing the recovery codes.",
  {
    code: "An authenticator code or an unused recovery code.",
    method:
      "`totp` for an authenticator code, `recovery_code` for a recovery code.",
  },
);

describeSchema(
  TwoFactorStatusResponseSchema,
  "The signed-in identity's two-factor state and the calling session's standing.",
);

describeSchema(
  TwoFactorSetupResponseSchema,
  "A new authenticator secret, pending until a code and root-key signature confirm it.",
  {
    setupChallenge:
      "Lowercase SHA-256 hex digest binding this pending secret; signed by the root signing key on `POST /auth/two-factor/enable`.",
  },
);

describeSchema(
  TwoFactorEnableResponseSchema,
  "Two-factor is on: the recovery codes, shown once, and the device token if one was asked for.",
);

describeSchema(
  TwoFactorRecoveryCodesResponseSchema,
  "New recovery codes, shown once; the previous codes no longer work.",
);

describeSchema(
  TwoFactorErrorResponseSchema,
  "A refused two-factor management request.",
  {
    code: "Why it was refused, such as `two_factor_invalid` for a code that did not match.",
  },
);

describeSchema(
  TwoFactorRootKeyRequiredResponseSchema,
  "Refusal when starting or confirming two-factor setup lacks a valid signature from the identity's root signing key.",
  {
    code: "Always `two_factor_root_key_required`.",
    error: "Human-readable refusal summary.",
  },
);

describeSchema(
  UpdateOrganizationRosterTwoFactorRequestSchema,
  "An administrator's two-factor requirement for one member.",
  {
    required:
      "True to refuse the member's sessions that did not pass a second factor.",
  },
);

describeSchema(
  OrganizationTwoFactorRequiredResponseSchema,
  "Refusal when an organization requires two-factor sign-in for a session that did not pass a second factor.",
  {
    code: "Always `organization_two_factor_required`.",
    error: "Human-readable refusal summary.",
    organizationId: "Organization whose two-factor policy refused the session.",
  },
);
