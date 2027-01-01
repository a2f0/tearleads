import type { World } from "@tearleads/bob-and-alice/harness/world";

/** When an update of `documentId` was damaged on the server, in epoch ms. */
interface DamagePeriod {
  readonly documentId: string;
  readonly from: number;
  readonly until: number;
}

/**
 * The incidents a run's own faults must cause on honest devices. Every other
 * incident is a failure.
 */
export class ExpectedIncidents {
  private readonly rewinds = new Set<string>();
  private readonly damage: DamagePeriod[] = [];

  /** A restore dropped a content-key rotation that this device had made. */
  addRewind(deviceLabel: string, documentId: string): void {
    this.rewinds.add(`${deviceLabel}:${documentId}`);
  }

  /**
   * An update of `documentId` was damaged during this time. Devices sync by
   * themselves, so any of them may have met it then, and must have reported it.
   * `until` is when it was repaired and no device was still reading.
   */
  addDamage(period: DamagePeriod): void {
    this.damage.push(period);
  }

  includes(deviceLabel: string, incident: unknown): boolean {
    if (typeof incident !== "object" || incident === null) return false;
    const field = (key: string): unknown => Reflect.get(incident, key);
    const objectId = field("objectId");
    if (typeof objectId !== "string") return false;
    const kind = `${String(field("code"))} ${String(field("operation"))}`;
    if (kind === "rollback document.content_key_rewind") {
      return this.rewinds.has(`${deviceLabel}:${objectId}`);
    }
    return (
      kind === "invalid_shape document.sync" &&
      this.wasDamaged(objectId, field("detectedAt")) &&
      this.wasDamaged(objectId, field("lastDetectedAt"))
    );
  }

  private wasDamaged(documentId: string, at: unknown): boolean {
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return this.damage.some(
      (period) =>
        period.documentId === documentId &&
        time >= period.from &&
        time <= period.until,
    );
  }
}

/** Each incident of `world`'s devices that no fault of the run explains. */
export function unexpectedIncidents(
  world: World,
  expected: ExpectedIncidents,
): { readonly device: string; readonly incident: unknown }[] {
  return world.allUsers
    .flatMap(({ devices }) => devices)
    .flatMap((device) =>
      device.incidents
        .filter((incident) => !expected.includes(device.label, incident))
        .map((incident) => ({ device: device.label, incident })),
    );
}
