import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SESSION_RETRY_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "session-retry-refuses-pending-renewal",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { JoinPendingRenewal: "FALSE" },
    expect: { kind: "invariant", name: "HonestRenewalReplays" },
    why: "Concurrent requests must join renewal after its token is installed but before its callback completes (#2485 finding 3).",
  },
  {
    id: "session-retry-blind-token-change",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { RequireKnownReplacement: "FALSE", RecheckDispatch: "FALSE" },
    expect: { kind: "invariant", name: "RetryKeepsActor" },
    why: "An expired request must not execute under a replacement identity (#2485 finding 3).",
  },
  {
    id: "session-retry-renewal-switch",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { BindRenewalCompletion: "FALSE" },
    expect: { kind: "invariant", name: "RetryKeepsActor" },
    why: "An expired request must not execute under a replacement identity (#2485 finding 3).",
  },
  {
    id: "session-retry-notification-switch",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { RecheckDispatch: "FALSE" },
    expect: { kind: "invariant", name: "RetryKeepsActor" },
    why: "An expired request must not execute under a replacement identity (#2485 finding 3).",
  },
  {
    id: "session-retry-retired-caller",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { RecheckCallerScope: "FALSE" },
    expect: { kind: "invariant", name: "RetiredCallersNeitherRenewNorReplay" },
    why: "A request whose callers all retired, as on an organization switch, must neither renew the session nor replay (#3079).",
  },
  {
    id: "session-retry-renewal-for-other-user",
    module: "formal/tla/local-trust/identity/SessionRetryIdentity.tla",
    config: "formal/tla/local-trust/identity/SessionRetryIdentity.cfg",
    constants: { CheckRenewedUser: "FALSE" },
    expect: { kind: "invariant", name: "RetryKeepsActor" },
    why: "A renewal that installs another user's session must not count, or the expired request replays as that user.",
  },
];
