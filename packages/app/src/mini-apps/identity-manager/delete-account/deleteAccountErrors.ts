import type {
  EngineClient,
  PurchasesCapability,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  AccountDeletionRequestError,
  loadEngineBillingManagementUrl,
} from "@tearleads/client-sdk/engine-workflows";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { capacitorNativePlatform } from "../../../host/isCapacitor";

const APPLE_SUBSCRIPTION_MANAGEMENT_URL =
  "https://apps.apple.com/account/subscriptions";
const GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL =
  "https://play.google.com/store/account/subscriptions";
const PURCHASES_RESET_TIMEOUT_MS = 3_000;

export interface AccountDeletionFailureClassification {
  readonly keepConfirmationOpen: boolean;
  readonly message: string;
  readonly refreshStatus: boolean;
  readonly requireTwoFactor?: boolean | undefined;
}

export function describeAccountDeletionLoadError(error: unknown): string {
  if (error instanceof AccountDeletionRequestError) {
    if (error.status === 401) {
      return "Your session expired. Log in again to review account deletion.";
    }
    return error.message;
  }
  return "Could not load account deletion details. Check your connection and try again.";
}

const ACCOUNT_DELETE_ERROR_CLASSIFICATIONS: Readonly<
  Record<string, AccountDeletionFailureClassification>
> = {
  [ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired]: {
    keepConfirmationOpen: true,
    message:
      "Enter a two-factor authenticator code or recovery code to confirm deletion.",
    refreshStatus: false,
    requireTwoFactor: true,
  },
  [ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid]: {
    keepConfirmationOpen: true,
    message:
      "That two-factor code did not match or was already used. Try again.",
    refreshStatus: false,
  },
  [ACCOUNT_DELETE_ERROR_CODES.twoFactorLocked]: {
    keepConfirmationOpen: true,
    message:
      "Too many incorrect two-factor codes. Wait 15 minutes, then try again.",
    refreshStatus: false,
  },
  [ACCOUNT_DELETE_ERROR_CODES.nativeSubscriptionAcknowledgementRequired]: {
    keepConfirmationOpen: false,
    message:
      "Confirm that you understand your App Store or Google Play subscription must be cancelled separately before deleting your account.",
    refreshStatus: true,
  },
  [ACCOUNT_DELETE_ERROR_CODES.rootForbidden]: {
    keepConfirmationOpen: false,
    message:
      "Platform operators cannot self-delete while assigned to the operator administration group.",
    refreshStatus: true,
  },
  [ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization]: {
    keepConfirmationOpen: false,
    message:
      "Transfer administration or remove other members from blocking organizations before deleting your account.",
    refreshStatus: true,
  },
  [ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed]: {
    keepConfirmationOpen: false,
    message:
      "Could not cancel your active subscription with the billing provider. Your account was not deleted. Try again shortly.",
    refreshStatus: false,
  },
};

export function classifyAccountDeletionError(
  error: unknown,
): AccountDeletionFailureClassification {
  if (error instanceof AccountDeletionRequestError) {
    const mapped =
      error.code !== null
        ? ACCOUNT_DELETE_ERROR_CLASSIFICATIONS[error.code]
        : undefined;
    if (mapped) {
      return mapped;
    }
    if (error.status === 401) {
      return {
        keepConfirmationOpen: false,
        message: "Your session expired. Log in again to delete your account.",
        refreshStatus: false,
      };
    }
    return {
      keepConfirmationOpen: true,
      message: error.message,
      refreshStatus: false,
    };
  }
  return {
    keepConfirmationOpen: true,
    message:
      "Could not reach the server. Your account was not deleted. Try again.",
    refreshStatus: false,
  };
}

export function isSafeHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function resolveNativeSubscriptionManagementFallbackUrl():
  | string
  | null {
  const platform = capacitorNativePlatform();
  if (platform === "ios") {
    return APPLE_SUBSCRIPTION_MANAGEMENT_URL;
  }
  if (platform === "android") {
    return GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL;
  }
  return null;
}

async function resetPurchasesBounded(
  purchases: PurchasesCapability,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(purchases.reset()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PURCHASES_RESET_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface LocalAccountWipeInput {
  readonly clearBackgroundSyncProfile: (() => Promise<void>) | undefined;
  readonly clearNativeCache: (() => Promise<void>) | undefined;
  readonly clearSessions: () => void;
  readonly destroyKey: (signingFingerprint: string) => Promise<boolean>;
  readonly logError: (message: string, error: unknown) => void;
  readonly purchases: PurchasesCapability | null;
  readonly signingFingerprint: string;
  readonly wasLastIdentity: boolean;
}

export async function runLocalAccountWipe(
  input: LocalAccountWipeInput,
): Promise<readonly string[]> {
  const warnings: string[] = [];
  input.clearSessions();

  if (input.clearBackgroundSyncProfile) {
    try {
      await input.clearBackgroundSyncProfile();
    } catch (error: unknown) {
      input.logError("Failed to clear background sync profile", error);
      warnings.push(
        "Could not clear native background sync settings automatically.",
      );
    }
  }

  if (input.purchases) {
    try {
      await resetPurchasesBounded(input.purchases);
    } catch (error: unknown) {
      input.logError(
        "Failed to reset purchases state after account deletion",
        error,
      );
    }
  }

  const destroyed = await input.destroyKey(input.signingFingerprint);
  if (!destroyed) {
    throw new Error(
      "Another identity operation is in progress. Retry local cleanup to finish removing keys and data from this device.",
    );
  }

  if (input.wasLastIdentity && input.clearNativeCache) {
    try {
      await input.clearNativeCache();
    } catch (error: unknown) {
      input.logError(
        "Failed to clear native cache after account deletion",
        error,
      );
      warnings.push(
        "Could not clear staged native preview files automatically.",
      );
    }
  }

  return warnings;
}

export async function loadNativeManagementUrl(input: {
  readonly defaultOrganizationId: string;
  readonly engineClient: EngineClient | null;
  readonly tearleads: Pick<Tearleads, "organizations">;
}): Promise<string | null> {
  try {
    const result = input.engineClient
      ? await loadEngineBillingManagementUrl(
          input.engineClient,
          input.defaultOrganizationId,
        )
      : await input.tearleads.organizations.loadBillingManagementUrl(
          input.defaultOrganizationId,
        );
    const url = result?.managementUrl ?? null;
    if (url && isSafeHttpsUrl(url)) {
      return url;
    }
  } catch {
    // Fall back to the platform store subscription management URL when available.
  }
  return resolveNativeSubscriptionManagementFallbackUrl();
}
