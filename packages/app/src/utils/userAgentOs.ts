/**
 * Operating-system parsing from a user-agent string, refined by UA-CH hints.
 *
 * Shared by the System Monitor's Environment tab and by the device descriptor
 * an install seals into its user's device chain. Parsing a user-agent string
 * is guesswork by nature; callers that show the result to a person let them
 * correct it.
 */

/**
 * Navigator APIs lib.dom does not declare yet.
 *
 * Declared rather than cast at the call site, so these reads stay free of type
 * assertions (see scripts/checks/lintPackageAssertions.ts). It lives here, inside an
 * imported module, rather than in a standalone .d.ts: the deployment targets
 * compile this package's sources directly instead of through project
 * references, and a global .d.ts that nothing imports would only load in this
 * package's own tsconfig program.
 */
declare global {
  /** User-Agent Client Hints returned by `getHighEntropyValues`. */
  interface NavigatorUAHighEntropyValues {
    readonly platformVersion?: string;
  }

  interface NavigatorUAData {
    getHighEntropyValues(
      hints: ReadonlyArray<string>,
    ): Promise<NavigatorUAHighEntropyValues>;
  }

  interface Navigator {
    /**
     * Chromium-only. Carries the true OS version that Chromium freezes out of
     * the user-agent string.
     */
    readonly userAgentData?: NavigatorUAData;
  }
}

export const UNKNOWN_ENVIRONMENT_VALUE = "unknown";

export interface UserAgentIdentity {
  readonly name: string;
  readonly version: string;
}

export function parseOsFromUserAgent(userAgent: string): UserAgentIdentity {
  // iOS/iPadOS write the version with underscores ("OS 17_5_1").
  const ios = /(?:iPhone|iPad|iPod).*?OS (\d+(?:_\d+)*)/u.exec(userAgent);
  if (ios?.[1]) {
    return { name: "iOS", version: ios[1].replaceAll("_", ".") };
  }

  const android = /Android (\d+(?:\.\d+)*)/u.exec(userAgent);
  if (android?.[1]) {
    return { name: "Android", version: android[1] };
  }

  const macOs = /Mac OS X (\d+(?:[._]\d+)*)/u.exec(userAgent);
  if (macOs?.[1]) {
    return { name: "macOS", version: macOs[1].replaceAll("_", ".") };
  }

  if (/CrOS/u.test(userAgent)) {
    return { name: "ChromeOS", version: UNKNOWN_ENVIRONMENT_VALUE };
  }

  const windows = /Windows NT (\d+(?:\.\d+)*)/u.exec(userAgent);
  if (windows?.[1]) {
    return { name: "Windows", version: windows[1] };
  }

  if (/Linux/u.test(userAgent)) {
    return { name: "Linux", version: UNKNOWN_ENVIRONMENT_VALUE };
  }

  return {
    name: UNKNOWN_ENVIRONMENT_VALUE,
    version: UNKNOWN_ENVIRONMENT_VALUE,
  };
}

/**
 * Maps a UA-CH `platformVersion` onto a Windows marketing version.
 *
 * Windows 11 still reports "Windows NT 10.0" in its user-agent string, so the
 * UA alone cannot tell 10 from 11. The client hint can: Microsoft ships the
 * OS build major as the platform version, where 1-12 is Windows 10 and 13+ is
 * Windows 11.
 */
export function resolveWindowsVersion(platformVersion: string): string {
  const major = Number.parseInt(platformVersion.split(".")[0] ?? "", 10);
  if (Number.isNaN(major)) {
    return UNKNOWN_ENVIRONMENT_VALUE;
  }
  if (major === 0) {
    // Pre-Windows-10 releases all report 0 and are not distinguishable here.
    return "8.1 or earlier";
  }
  return major >= 13 ? "11" : "10";
}

/**
 * Refines a user-agent parse with UA-CH high-entropy hints.
 *
 * Chromium freezes the OS version in the user-agent string — every macOS
 * Chrome claims "10_15_7" regardless of the real version, and Windows 11 claims
 * "Windows NT 10.0". Reporting those verbatim would put confidently wrong data
 * in a support report, so where the hints are available they win.
 */
export function applyHighEntropyHints(
  os: UserAgentIdentity,
  hints: { readonly platformVersion?: string | undefined },
): UserAgentIdentity {
  const { platformVersion } = hints;
  if (platformVersion === undefined || platformVersion === "") {
    return os;
  }

  if (os.name === "Windows") {
    return { name: os.name, version: resolveWindowsVersion(platformVersion) };
  }

  return { name: os.name, version: platformVersion };
}

export function formatIdentity(identity: UserAgentIdentity): string {
  if (identity.name === UNKNOWN_ENVIRONMENT_VALUE) {
    return UNKNOWN_ENVIRONMENT_VALUE;
  }
  if (identity.version === UNKNOWN_ENVIRONMENT_VALUE) {
    return identity.name;
  }
  return `${identity.name} ${identity.version}`;
}

/** The UA-CH platform version, or no hints where the browser has none. */
export async function readHighEntropyHints(): Promise<{
  readonly platformVersion?: string | undefined;
}> {
  if (typeof navigator === "undefined" || !navigator.userAgentData) return {};
  try {
    return await navigator.userAgentData.getHighEntropyValues([
      "platformVersion",
    ]);
  } catch {
    return {};
  }
}
