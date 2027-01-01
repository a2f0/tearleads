/**
 * A subsystem names a vertical slice or platform concern and indexes its paths.
 * Import direction stays enforced by `dependency-cruiser.config.ts` (lanes,
 * layers, planes). A subsystem may span several layers (e.g. Containers spans
 * routes/, services/, and orchestration workflows), which is exactly the
 * scatter the registry makes greppable. A subsystem that declares a `surface`
 * is also a boundary: other subsystems may import only those files.
 *
 * See `docs/subsystems.md` for the human-facing table and
 * `docs/developer/architecture-vocabulary.md` for how this term relates to
 * plane/layer/lane/facade.
 */
export interface Subsystem {
  /** Stable proper noun used in docs, PR descriptions, and conversation. */
  readonly name: string;
  /** Owning package short name (matches the keys in `packageSourcePath`). */
  readonly package: string;
  /** One-line statement of what the subsystem owns. */
  readonly responsibility: string;
  /** The public seam callers should reach for, in prose. */
  readonly seam: string;
  /**
   * Path prefixes (directories, written with a trailing `/`) and exact files the
   * subsystem owns. Across a registered package these must partition every
   * production source file with no overlaps and no gaps; the partition is
   * enforced by the `*-subsystem-registry-covers-every-source-file` lint check.
   */
  readonly paths: readonly string[];
  /**
   * The files other subsystems may import, written like `paths`: its facade
   * indexes and the contract modules it deliberately exposes. Enforced by the
   * `subsystem-imports-use-declared-surface` lint check. Omitted, any file may
   * be imported, as for platform subsystems such as SQLite Runtime.
   */
  readonly surface?: readonly string[];
}

/**
 * Subsystem names in dependency order: each inner list is one subsystem layer,
 * lowest first, and its names are ordered lowest first too. A production file
 * may import at runtime only from subsystems ranked below its own. Enforced by
 * `subsystem-imports-follow-layer-order`.
 */
export type SubsystemLayers = readonly (readonly string[])[];

export type PackageSubsystemRow =
  | readonly [
      name: string,
      responsibility: string,
      seam: string,
      paths: readonly string[],
    ]
  | readonly [
      name: string,
      responsibility: string,
      seam: string,
      paths: readonly string[],
      surface: readonly string[],
    ];

export function definePackageSubsystems(
  pkg: string,
  root: string,
  rows: readonly PackageSubsystemRow[],
  surfaces?: Readonly<Record<string, readonly string[] | null>>,
): readonly Subsystem[] {
  if (surfaces) {
    const rowNames = new Set(rows.map(([name]) => name));
    for (const surfaceName of Object.keys(surfaces)) {
      if (!rowNames.has(surfaceName)) {
        throw new Error(
          `Unknown subsystem surface "${surfaceName}" for package "${pkg}".`,
        );
      }
    }
  }
  const prefix = (relativePaths: readonly string[]): readonly string[] =>
    relativePaths.map((relativePath) => `${root}/${relativePath}`);
  return rows.map(([name, responsibility, seam, paths, explicitSurface]) => {
    let surface = explicitSurface;
    if (surface === undefined && surfaces) {
      if (!Object.hasOwn(surfaces, name)) {
        throw new Error(
          `Missing subsystem surface entry for "${name}" in package "${pkg}" (use null to mark intentionally open).`,
        );
      }
      const mapped = surfaces[name];
      if (mapped !== null) {
        surface = mapped;
      }
    }
    return {
      name,
      package: pkg,
      responsibility,
      seam,
      paths: prefix(paths),
      ...(surface !== undefined ? { surface: prefix(surface) } : {}),
    };
  });
}
