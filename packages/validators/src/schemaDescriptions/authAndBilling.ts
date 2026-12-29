import { describeSchema } from "../jsonSchemaAnnotations";
import {
  ChallengeRequestSchema,
  RegistrationRequestSchema,
  RevenueCatIncomingWebhookEventSchema,
  RevenueCatSubscriberAttributeSchema,
  RevenueCatTransferWebhookEventSchema,
  RevenueCatWebhookEventSchema,
  RevenueCatWebhookRequestSchema,
  StripeCheckoutRequestSchema,
  StripeCheckoutSessionRequestSchema,
  StripePlanChangeRequestSchema,
  VerifyRequestSchema,
} from "../request";
import {
  BillingErrorResponseSchema,
  ChallengeResponseSchema,
  DestroySessionResponseSchema,
  ErrorResponseSchema,
  HealthResponseSchema,
  ListSessionsResponseSchema,
  OrganizationBillingHistoryEntrySchema,
  OrganizationBillingHistoryResponseSchema,
  OrganizationBillingManagementUrlResponseSchema,
  OrganizationBillingResponseSchema,
  OrganizationNativePurchaseEligibilityResponseSchema,
  OrganizationReadModelSnapshotSchema,
  PaymentRequiredErrorResponseSchema,
  RegistrationConflictResponseSchema,
  RegistrationResponseSchema,
  RevenueCatWebhookResponseSchema,
  SessionFailureResponseSchema,
  StripeCancelResponseSchema,
  StripeCheckoutErrorResponseSchema,
  StripeCheckoutIntentResponseSchema,
  StripeCheckoutOptionsResponseSchema,
  StripeCheckoutSessionResponseSchema,
  StripePlanChangeErrorResponseSchema,
  StripePlanChangeResponseSchema,
  StripeSyncOptionResponseSchema,
  StripeWebhookResponseSchema,
  UserIdentityResponseSchema,
  UserSessionResponseSchema,
  VerifyFailureResponseSchema,
  VerifySuccessResponseSchema,
  WebSocketTicketResponseSchema,
} from "../response";
import { RootIdentityPopSchema } from "../rootIdentityPopSchemas";

describeSchema(
  ChallengeRequestSchema,
  "Asks for a sign-in challenge for a registered identity.",
  {
    fingerprint:
      "Lowercase hex SHA-256 fingerprint of the ML-DSA-87 public key signing in: the identity's root signing key, or an active device's.",
  },
);

describeSchema(
  ChallengeResponseSchema,
  "A one-time sign-in challenge that the client signs and returns to `POST /auth/verify`.",
  {
    challenge:
      "Random hex challenge; it expires after a short time and can be verified once.",
  },
);

describeSchema(
  VerifyRequestSchema,
  "Proves possession of an identity's signing key by signing the sign-in challenge.",
  {
    fingerprint: "Fingerprint the challenge was issued for.",
    signature:
      "Base64 ML-DSA-87 signature over the challenge, bound to the API origin and fingerprint.",
    twoFactor:
      "The second factor, for an identity with two-factor on and no remembered device.",
    twoFactorDeviceToken:
      "The token a remembered device received; it stands in for a code while valid.",
  },
);

describeSchema(
  VerifySuccessResponseSchema,
  "A successful sign-in: the new session's bearer token and where the user's data starts.",
  {
    isRoot:
      "True for a platform operator; it only reveals the root console, and the API enforces root access itself.",
    organizationId: "The user's default organization.",
    rootContainerId:
      "Root container of the default organization, or null after that organization was purged; clients verify its role from signed state.",
    token: "Bearer token for the `Authorization` header of later requests.",
    twoFactorDeviceToken:
      "Issued when the sign-in asked to remember this device; send it with later sign-ins.",
    wsTicket:
      "Single-use ticket for this session's first WebSocket connection.",
  },
);

describeSchema(VerifyFailureResponseSchema, "A refused sign-in.", {
  code: "`account_deleted` when the signature was valid but the account was permanently deleted, or `account_suspended` when an operator suspended it; treat both as terminal. `two_factor_required`, `two_factor_invalid`, or `two_factor_locked` when the identity has two-factor on: ask the person for a code.",
});

describeSchema(
  RootIdentityPopSchema,
  "Root-signed proof-of-possession statement binding the user's root ML-DSA-87 signing key, root ML-KEM-1024 recovery key, and identity-link v1 bundle commitment.",
  {
    identityBundleFingerprint:
      "SHA-256 identity-link v1 commitment binding `identityTrustDomain`, `userId`, and both root public keys.",
    identityTrustDomain:
      "Canonical deployment identity trust domain bound into `identityBundleFingerprint`.",
    rootRecoveryKeyFingerprint:
      "SHA-256 fingerprint of the root identity's ML-KEM-1024 recovery key.",
    rootSigningKeyFingerprint:
      "SHA-256 fingerprint of the root identity's ML-DSA-87 signing key.",
    signature:
      "Base64 ML-DSA-87 signature by the root signing key over the canonical `root_identity_pop` payload.",
    signedAt: "Canonical UTC ISO-8601 signing timestamp.",
    suite: "Signing suite (`ml-dsa87-root-identity-pop-v1`).",
    userId: "Registered user id committed into the proof of possession.",
    version: "Wire format version (`1`).",
  },
);

describeSchema(
  RegistrationRequestSchema,
  "A new identity's public keys plus every signed artifact that bootstraps its personal organization, all created atomically.",
  {
    acceptedLegalTermsVersion:
      "The Privacy Policy and Terms of Service revision the user agreed to before registering: the documents' shared effective date (`YYYY-MM-DD`). The API registers only the current revision and records it, with the time of registration, on the identity.",
    encapsulationPublicKey:
      "Base64 ML-KEM-1024 root recovery public key that key epochs are wrapped to for cold recovery.",
    initialUserDeviceState:
      "Genesis signed user device state bundle enrolling the registering install's first device and opening user key epoch 1.",
    rootIdentityPop:
      "Root-signed proof-of-possession statement stored on the user identity and queued into the transparency log.",
    signingPublicKey:
      "Base64 ML-DSA-87 public key that signs the identity's events and sign-in challenges.",
    initialSystemContainers:
      "The organization's other system containers, such as Trash, each with its metadata document.",
  },
);

describeSchema(
  OrganizationReadModelSnapshotSchema,
  "Initial atomic read-model snapshot carried by organization provisioning responses so clients start warm with the founding cursor. Display data only, never authority.",
);

describeSchema(
  RegistrationResponseSchema,
  "Acknowledges a registration by the ids and hashes of what it created, plus a sign-in challenge.",
  {
    challenge:
      "Sign-in challenge to sign and send to `POST /auth/verify`, so the new identity can sign in without another request.",
    committedCoreMetadataUpdateIds:
      "Ids of the seeded metadata updates the server committed with the provisioning.",
    committedProfileUpdateIds:
      "Ids of the seeded profile updates the server committed with the provisioning.",
    readModel:
      "Initial read-model snapshot and cursor of the provisioned organization so the registering install starts warm.",
    rootBundleDigest:
      "Citation digest of the bundle a writer projection serves for the root container's genesis manifest; the author caches its own bundle for citation only when it matches.",
    rootMetadataAccessEpoch:
      "Access epoch of the root container's metadata document.",
    rootMetadataAccessStateHash:
      "Access state hash of the root container's metadata document.",
    commitLsn:
      "Commit LSN read after the registration committed; the client keeps it for every seeded document and passes it as `minLsn` on that document's next read. Null when the position could not be read after the commit.",
    commitLsnMode:
      "`tracked` for a durable backend position; `untracked` with the `0/0` sentinel when the backend cannot report one.",
  },
);

describeSchema(
  UserIdentityResponseSchema,
  "A user's registered public keys. Clients trust them only after matching an identity link or an existing identity pin.",
  {
    encapsulationKeyFingerprint:
      "SHA-256 fingerprint of `encapsulationPublicKey`.",
    encapsulationPublicKey: "Base64 ML-KEM-1024 public key.",
    rootIdentityPop:
      "Root-signed proof-of-possession statement submitted at registration.",
    signingKeyFingerprint: "SHA-256 fingerprint of `signingPublicKey`.",
    signingPublicKey: "Base64 ML-DSA-87 public key.",
    transparencyProof:
      "Unified transparency proof envelope proving inclusion of this user's `root_identity_pop` leaf when an active transparency log is configured.",
  },
);

describeSchema(
  UserSessionResponseSchema,
  "One of the signed-in user's live sessions.",
  {
    deviceId:
      "The device that the session belongs to: the one whose key signed in, or the one that a root session enrolled. Null for a root session that has enrolled none.",
    id: "Session id, used to sign the session out.",
    ipAddresses: "IP addresses the session has been used from.",
    isCurrent: "True for the session that made this request.",
    signingKeyFingerprint:
      "Fingerprint of the signing key that opened the session.",
  },
);

describeSchema(
  ListSessionsResponseSchema,
  "The signed-in user's live sessions.",
);

describeSchema(
  DestroySessionResponseSchema,
  "Confirms that a session was signed out.",
);

describeSchema(
  WebSocketTicketResponseSchema,
  "A single-use ticket for one WebSocket connection to the realtime hint gateway.",
  {
    ticket:
      "Opaque ticket, passed in the WebSocket upgrade URL and deleted on first use.",
  },
);

describeSchema(
  RegistrationConflictResponseSchema,
  "A 409 from registration: the signing key is already registered, or the agreed legal terms revision is not the current one.",
  {
    code: "`legal_terms_outdated` only when the registration named a legal terms revision other than the current one; a key that is already registered carries no code.",
  },
);

describeSchema(
  SessionFailureResponseSchema,
  "A 401 from a route that needs a session.",
  {
    code: "`session_refresh_required` only when the server positively identified a stale or invalid session; other 401s carry no code.",
  },
);

describeSchema(
  ErrorResponseSchema,
  "The plain error envelope: a human-readable message for diagnostics, never for program decisions.",
);

describeSchema(HealthResponseSchema, "The health check answer.");

describeSchema(
  RevenueCatWebhookRequestSchema,
  "The envelope RevenueCat posts to the billing webhook.",
);

describeSchema(
  RevenueCatIncomingWebhookEventSchema,
  "A RevenueCat event: either a subscription lifecycle event or a receipt transfer.",
);

describeSchema(
  RevenueCatWebhookEventSchema,
  "A RevenueCat subscription lifecycle event, as far as organization billing reads it.",
  {
    id: "RevenueCat event id; a repeated delivery of the same id is a duplicate.",
    app_user_id:
      "RevenueCat App User ID, which is the Tearleads user id that made the purchase.",
    subscriber_attributes:
      "RevenueCat subscriber attributes; never trusted for Stripe-store events, and used only for initial native-store personal-organization attribution.",
  },
);

describeSchema(
  RevenueCatTransferWebhookEventSchema,
  "A RevenueCat receipt transfer, which moves a store purchase between App User IDs.",
  {
    transferred_from: "App User IDs that held the purchase before.",
    transferred_to: "App User IDs that hold the purchase now.",
  },
);

describeSchema(
  RevenueCatSubscriberAttributeSchema,
  "One RevenueCat subscriber attribute; a cleared value is null.",
);

describeSchema(
  RevenueCatWebhookResponseSchema,
  "Acknowledges a RevenueCat delivery.",
  {
    outcome:
      "`applied` when billing changed, `duplicate` for an event id already handled, `ignored` when it needed no change.",
  },
);

describeSchema(StripeWebhookResponseSchema, "Acknowledges a Stripe delivery.", {
  outcome:
    "`associated` when a first paid invoice bound the subscription, `reconciled` when a renewal refreshed it, `ignored` otherwise.",
});

describeSchema(
  OrganizationBillingResponseSchema,
  "An organization's sync billing snapshot: whether it may sync, its plan period, and its seats.",
  {
    status:
      "Billing state; it decides whether the organization may sync at all. A `local` organization is free and syncs nothing.",
    activeMemberCount:
      "Members reachable through the signed `Members` group, as the server counts them.",
    assignedSeatCount:
      "Members who hold a sync seat; always the length of `assignedUserIds`.",
    assignedUserIds: "Members who may sync within the licensed seat count.",
    currentUserHasSyncSeat: "True when the caller holds one of the sync seats.",
    canCancelDirectly:
      "True when a Stripe subscription can be cancelled from the app, even while a native store owns billing.",
    subscriptionSource:
      "Store of record for the current or lapsed subscription, or null when nothing would conflict with a new purchase.",
    seatCount: "Licensed seats in the current paid period.",
    pendingSeatCount:
      "Seat count of a scheduled plan change that has not applied yet: a native change the store scheduled, or the smaller plan a Stripe subscription renews at.",
    disabledAt: "When sync stopped because billing lapsed.",
    purgeAfter:
      "When a disabled organization's synced data becomes eligible for purge.",
  },
);

describeSchema(
  OrganizationBillingHistoryEntrySchema,
  "One recorded billing event of an organization. Amounts are in the currency's minor unit as the provider reported them.",
  {
    seatDelta: "Change in seats this event caused; negative for a reduction.",
    unitAmount:
      "Price per billing period; for a recognized native grant, its canonical monthly USD list price.",
    totalAmount: "Amount actually charged, in `totalCurrency`.",
  },
);

describeSchema(
  OrganizationBillingHistoryResponseSchema,
  "An organization's billing events, newest first.",
);

describeSchema(
  OrganizationBillingManagementUrlResponseSchema,
  "Where an administrator manages a native store subscription.",
  {
    managementUrl:
      "App Store or Google Play management page, or null when there is no native subscription or the lookup failed.",
  },
);

describeSchema(
  OrganizationNativePurchaseEligibilityResponseSchema,
  "Whether the caller may start a native store purchase for the organization, and why not when refused.",
);

describeSchema(BillingErrorResponseSchema, "A refused billing request.", {
  code: "Machine-readable reason, such as an empty roster or a roster larger than any plan.",
});

describeSchema(
  PaymentRequiredErrorResponseSchema,
  "The 402 a sync write gets when its organization cannot sync.",
  {
    organizationId: "Organization whose billing refused the write.",
    reason:
      "`billing_inactive` when the organization has no active plan; `sync_seat_unassigned` when the caller holds no sync seat.",
  },
);

describeSchema(
  StripeSyncOptionResponseSchema,
  "One Stripe plan the organization can buy, shaped for the billing panel.",
  {
    seatLimit: "Most members the plan covers.",
    unitAmount:
      "Price in the currency's minor unit, or null when Stripe has no price.",
    intervalCount:
      "Number of intervals in one billing period, or null when Stripe omits it.",
  },
);

describeSchema(
  StripeCheckoutOptionsResponseSchema,
  "Every Stripe plan whose capacity covers the organization's current roster, smallest first.",
);

describeSchema(
  StripeCheckoutIntentResponseSchema,
  "The subscription started when the buyer pressed Pay, and what Stripe's Payment Element needs to confirm its first payment.",
  {
    clientSecret:
      "Stripe PaymentIntent client secret; pass it only to Stripe.js.",
  },
);

describeSchema(
  StripeCheckoutRequestSchema,
  "The plan the buyer chose when they pressed Pay.",
  {
    priceId:
      "Stripe Price id of the chosen plan, from the checkout options. The server charges only this Price and returns 409 `billing_checkout_plan_unavailable` when the roster has outgrown it.",
  },
);

describeSchema(StripeCheckoutErrorResponseSchema, "A refused checkout.", {
  code: "Machine-readable reason: an empty roster, a roster larger than any plan, or `billing_checkout_plan_unavailable` when the chosen plan is no longer offered.",
});

describeSchema(
  StripeCheckoutSessionResponseSchema,
  "A hosted Stripe Checkout page.",
  {
    url: "Checkout URL, or null when Stripe checkout is not configured.",
  },
);

describeSchema(
  StripeCancelResponseSchema,
  "The result of cancelling a Stripe subscription at period end.",
  {
    cancelAt:
      "Unix time in seconds when sync ends, or null when the subscription was already cancelling.",
  },
);

describeSchema(
  StripePlanChangeRequestSchema,
  "The plan an administrator chose for the organization's active Stripe subscription.",
  {
    currentSeatCount:
      "Seat count of the plan the administrator saw when choosing. A different current plan (it renewed or changed meanwhile) gets 409 `billing_plan_change_unavailable`, so the choice is never charged differently than shown.",
    priceId:
      "Stripe Price id of the chosen plan, from the checkout options. It must cover the `Members` roster.",
  },
);

describeSchema(
  StripePlanChangeResponseSchema,
  "A plan change that took effect.",
  {
    change:
      "`upgraded` when the prorated difference was paid and the larger capacity applies now, `scheduled` when the smaller plan takes effect at renewal, or `kept` when the current plan stays, cancelling any scheduled change.",
  },
);

describeSchema(StripePlanChangeErrorResponseSchema, "A refused plan change.", {
  code: "Machine-readable reason: `billing_plan_change_payment_failed` when the upgrade's charge did not go through, or `billing_plan_change_unavailable` when the plan cannot be changed to now.",
});

describeSchema(
  StripeCheckoutSessionRequestSchema,
  "The plan the buyer chose for the hosted fallback, and where Stripe sends the browser back.",
  {
    priceId:
      "Stripe Price id of the chosen plan, from the checkout options. A plan the roster has outgrown gets 409 `billing_checkout_plan_unavailable`.",
    returnUrl:
      "Absolute HTTP(S) URL on one of the app origins the server allows.",
  },
);
