import type { World } from "@tearleads/bob-and-alice/harness/world";
import { installsOf } from "@tearleads/bob-and-alice/harness/worldHelpers";

/**
 * Incidents that a run's own faults must cause on honest devices: reading an
 * update while it is damaged, and meeting a content key older than one already
 * seen after a restore dropped its rotation.
 */
type FaultIncident =
  "invalid_shape document.sync" | "rollback document.content_key_rewind";

/** When a fault could cause `incident` for `documentId`, in epoch ms. */
interface FaultPeriod {
  readonly documentId: string;
  readonly from: number;
  readonly incident: FaultIncident;
  /** When it was put right and no device was still working on it. */
  readonly until: number;
}

/**
 * Devices sync by themselves, so any of them may meet a fault while it lasts,
 * and must then report it. Every other incident is a failure.
 */
export class ExpectedIncidents {
  private readonly periods: FaultPeriod[] = [];

  add(period: FaultPeriod): void {
    this.periods.push(period);
  }

  includes(incident: unknown): boolean {
    if (typeof incident !== "object" || incident === null) return false;
    const field = (key: string): unknown => Reflect.get(incident, key);
    const kind = `${String(field("code"))} ${String(field("operation"))}`;
    const periods = this.periods.filter(
      (period) =>
        period.incident === kind && period.documentId === field("objectId"),
    );
    // A device keeps one record of a repeated incident, from its first time to
    // its last, so these may belong to different periods.
    return [field("detectedAt"), field("lastDetectedAt")].every((at) => {
      const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
      return periods.some(({ from, until }) => time >= from && time <= until);
    });
  }
}

/** Each incident of `world`'s devices that no fault of the run explains. */
export function unexpectedIncidents(
  world: World,
  expected: ExpectedIncidents,
): { readonly device: string; readonly incident: unknown }[] {
  return world.allUsers
    .flatMap(installsOf)
    .flatMap((device) =>
      device.incidents
        .filter((incident) => !expected.includes(incident))
        .map((incident) => ({ device: device.label, incident })),
    );
}
