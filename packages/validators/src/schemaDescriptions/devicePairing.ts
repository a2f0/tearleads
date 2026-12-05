import { describeSchema } from "../jsonSchemaAnnotations";
import {
  CompleteDevicePairingRequestSchema,
  CreateDevicePairingRequestSchema,
} from "../request";
import {
  CancelDevicePairingResponseSchema,
  CompleteDevicePairingResponseSchema,
  CompletedDevicePairingStatusResponseSchema,
  CreateDevicePairingResponseSchema,
  DevicePairingStatusResponseSchema,
  GetDevicePairingResponseSchema,
  PendingDevicePairingStatusResponseSchema,
} from "../response";

describeSchema(
  CreateDevicePairingRequestSchema,
  "A new device's self-signed public keys for opening a public-key pairing rendezvous.",
  {
    deviceId: "Random UUIDv4 identifying the new device.",
    encapsulationPublicKey: "Base64 ML-KEM-1024 public key of the new device.",
    sealedDescriptor:
      "The new device's platform and operating system, sealed under a key derived from the out-of-band pairing nonce, or null. The server cannot read it.",
    selfSignature:
      "Base64 ML-DSA-87 signature by the new device proving possession of its signing private key.",
    signingPublicKey: "Base64 ML-DSA-87 public key of the new device.",
  },
);

describeSchema(
  CreateDevicePairingResponseSchema,
  "Identifiers for a newly opened pairing rendezvous.",
  {
    expiresAt: "ISO-8601 UTC timestamp after which the rendezvous expires.",
    pairingId:
      "128-bit hex identifier shared out-of-band with the approving device.",
    statusToken:
      "Secret 256-bit hex bearer token used only by the new device to poll or cancel this rendezvous.",
  },
);

describeSchema(
  GetDevicePairingResponseSchema,
  "Pending device pairing details returned to an authenticated approving device.",
  {
    deviceId: "UUIDv4 of the new device requesting enrollment.",
    encapsulationPublicKey: "Base64 ML-KEM-1024 public key of the new device.",
    expiresAt: "ISO-8601 UTC expiration timestamp of the rendezvous.",
    pairingId: "128-bit hex identifier of the rendezvous.",
    sealedDescriptor:
      "The new device's sealed platform and operating system as it submitted them, or null.",
    selfSignature: "Base64 ML-DSA-87 proof-of-possession signature.",
    signingPublicKey: "Base64 ML-DSA-87 public key of the new device.",
  },
);

describeSchema(
  CompleteDevicePairingRequestSchema,
  "Approval payload stored once the approving device has added the new device to the user's device chain.",
  {
    approvalTag:
      "HMAC-SHA-256 hex tag keyed by the out-of-band pairing nonce authenticating the root keys and head state hash.",
    headStateHash:
      "SHA-256 hex hash of the committed user device state that includes the newly paired device.",
    rootRecoveryPublicKey:
      "Base64 ML-KEM-1024 root recovery public key of the approving user.",
    rootSigningPublicKey:
      "Base64 ML-DSA-87 root signing public key of the approving user.",
    userId: "UUIDv4 of the approving user.",
  },
);

describeSchema(
  CompleteDevicePairingResponseSchema,
  "Confirmation that the pairing rendezvous was consumed and marked completed.",
  {
    pairingId: "128-bit hex identifier of the completed rendezvous.",
    status: "Always `completed`.",
  },
);

describeSchema(
  PendingDevicePairingStatusResponseSchema,
  "Status returned while waiting for an existing device to approve the pairing.",
  {
    expiresAt: "ISO-8601 UTC expiration timestamp.",
    pairingId: "128-bit hex identifier of the rendezvous.",
    status: "Always `pending`.",
  },
);

describeSchema(
  CompletedDevicePairingStatusResponseSchema,
  "Status returned once an existing device has approved the pairing and committed the new device to the chain.",
  {
    approvalTag:
      "HMAC-SHA-256 hex tag verified by the new device using its local pairing nonce.",
    expiresAt: "ISO-8601 UTC expiration timestamp of the rendezvous.",
    headStateHash:
      "SHA-256 hex hash of the committed user device state containing the new device.",
    pairingId: "128-bit hex identifier of the rendezvous.",
    rootRecoveryPublicKey:
      "Base64 ML-KEM-1024 root recovery public key of the approving account.",
    rootSigningPublicKey:
      "Base64 ML-DSA-87 root signing public key of the approving account.",
    status: "Always `completed`.",
    userId: "UUIDv4 of the approving account.",
  },
);

describeSchema(
  DevicePairingStatusResponseSchema,
  "Current status of a device pairing rendezvous: either pending approval or completed with the authenticated root identity payload.",
);

describeSchema(
  CancelDevicePairingResponseSchema,
  "Confirmation that the pairing rendezvous has been deleted.",
  {
    cancelled: "Always `true`.",
  },
);
