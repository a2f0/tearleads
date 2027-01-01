import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ACKNOWLEDGEMENT_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/PrincipalAcknowledgementRace",
    `
    acknowledgement-lost-predecessor | CapturePredecessor=FALSE | HonestReaderIsNotIncident | A delayed authenticated receipt must reconcile safely with concurrent readers (#2485 finding 4).
    acknowledgement-fork | RequireReceiptAncestry=FALSE | ReceiptIsOnCurrentBranch | A delayed authenticated receipt must reconcile safely with concurrent readers (#2485 finding 4).
    acknowledgement-regression | PreserveProgress=FALSE | ProgressIsMonotonic | A delayed authenticated receipt must reconcile safely with concurrent readers (#2485 finding 4).
    acknowledgement-cas-retry | RetryCAS=FALSE | liveness:HonestReceiptCompletes | A delayed authenticated receipt must reconcile safely with concurrent readers (#2485 finding 4).
    acknowledgement-uncovered-pin | DeferUncoveredPin=FALSE | HonestReaderIsNotIncident | A pin admitted without scoped history must defer the receipt, not report tampering (#2485 finding 4).
    acknowledgement-deferred-retry | RetryDeferredReceipt=FALSE | liveness:HonestReceiptCompletes | An honest deferred receipt must complete once a scoped read covers its pin and the host retries (#2485 finding 4).
    `,
  );
