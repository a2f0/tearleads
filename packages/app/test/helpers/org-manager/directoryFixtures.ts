import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import { ROUTED_TABLET_QUERY } from "@tearleads/windowing";
import type { NamedGrant } from "../../../src/mini-apps/org-manager/grants/namedGrants";

const DEFAULT_ROSTER_USER_ID = "550e8400-e29b-41d4-a716-446655440000";
const DEFAULT_PROFILE_DOCUMENT_ID = "550e8400-e29b-41d4-a716-446655440001";
const DEFAULT_DISABLED_BY_USER_ID = "550e8400-e29b-41d4-a716-446655440002";

export function createRosterUserFixture(
  overrides: Partial<OrganizationDirectoryUser> = {},
): OrganizationDirectoryUser {
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    disabledAt: null,
    disabledByUserId: null,
    twoFactorRequired: false,
    encapsulationKeyFingerprint: "encapsulation-fingerprint",
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-05-20T12:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: DEFAULT_PROFILE_DOCUMENT_ID,
    signingKeyFingerprint: "signing-fingerprint",
    status: "active",
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: DEFAULT_ROSTER_USER_ID,
    ...overrides,
  };
}

export function createDisabledRosterUserFixture(
  overrides: Partial<OrganizationDirectoryUser> = {},
): OrganizationDirectoryUser {
  return createRosterUserFixture({
    disabledAt: "2026-05-24T12:00:00.000Z",
    disabledByUserId: DEFAULT_DISABLED_BY_USER_ID,
    status: "disabled",
    updatedAt: "2026-05-24T12:00:00.000Z",
    ...overrides,
  });
}

export function createDirectoryFixture(
  overrides: Partial<OrganizationDirectory> = {},
): OrganizationDirectory {
  return {
    currentUser: { isOrgAdmin: true },
    organizationId: "organization-1",
    profileDocumentId: null,
    users: [createRosterUserFixture()],
    ...overrides,
  };
}

export function createUserDetailFixture(
  user: OrganizationDirectoryUser = createDisabledRosterUserFixture(),
  organizationId = "organization-1",
): Omit<OrganizationUserDetail, "grants"> & {
  grants: {
    directGrants: NamedGrant[];
    groupGrants: NamedGrant[];
  };
} {
  return {
    grants: {
      directGrants: [],
      groupGrants: [],
    },
    groups: [],
    organizationId,
    user,
  };
}

export interface TableLayoutController {
  readonly mockFrameWidth: (width: number) => void;
  readonly mockRoutedLayout: (tablet?: boolean) => void;
  readonly restore: () => void;
}

const noop = () => undefined;

export function createTableLayoutController(): TableLayoutController {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(
    globalThis.window ?? {},
    "matchMedia",
  );
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    globalThis.HTMLElement?.prototype ?? {},
    "clientWidth",
  );

  return {
    // happy-dom has no layout engine, so every clientWidth is 0 — which the
    // fold predicate reads as "not measured" and ignores. Stand in for the
    // layout the browser would do, which is the only way to exercise the
    // width-driven fold outside Playwright.
    mockFrameWidth(width: number): void {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", {
        configurable: true,
        get: () => width,
      });
    },
    mockRoutedLayout(tablet = false): void {
      document.documentElement.setAttribute("data-navigation-mode", "routed");
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: (query: string) => ({
          addEventListener: noop,
          addListener: noop,
          dispatchEvent: () => false,
          matches: query === ROUTED_TABLET_QUERY && tablet,
          media: query,
          onchange: null,
          removeEventListener: noop,
          removeListener: noop,
        }),
      });
    },
    restore(): void {
      document.documentElement.removeAttribute("data-navigation-mode");
      globalThis.localStorage.clear();
      if (originalClientWidth) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientWidth",
          originalClientWidth,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
      }
      if (originalMatchMedia) {
        Object.defineProperty(window, "matchMedia", originalMatchMedia);
      } else {
        Reflect.deleteProperty(window, "matchMedia");
      }
    },
  };
}
