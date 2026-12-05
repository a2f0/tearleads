import type { UserDeviceDescriptor } from "@tearleads/client-sdk";

/**
 * The operating system by name only: the kernel release Node reports is not
 * the version a person knows the system by, so it is left out.
 */
const OPERATING_SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  freebsd: "FreeBSD",
  linux: "Linux",
  win32: "Windows",
};

/** What this command line install seals into its device chain entry. */
export function cliDeviceDescriptor(
  platform: NodeJS.Platform = process.platform,
): UserDeviceDescriptor {
  return { os: OPERATING_SYSTEM_NAMES[platform] ?? null, platform: "cli" };
}
