import { USER_DEVICE_PLATFORMS } from "@tearleads/crypto";
import { useId } from "react";
import {
  MiniAppField,
  MiniAppInput,
  MiniAppSelect,
  MiniAppStatus,
} from "../../mini-app/MiniAppLayout";
import {
  DEVICE_PLATFORM_LABELS,
  type DeviceDescriptorDraft,
  parseDevicePlatform,
} from "./deviceDescriptorText";

/**
 * Asks the user to confirm or correct the platform and operating system a new
 * device reported before it is sealed into their device chain.
 */
export function DeviceDescriptorFields({
  disabled,
  draft,
  onChange,
  problem,
  reported,
}: {
  readonly disabled: boolean;
  readonly draft: DeviceDescriptorDraft;
  readonly onChange: (draft: DeviceDescriptorDraft) => void;
  /** Why the draft cannot be sealed, from `deviceDescriptorDraftProblem`. */
  readonly problem: string | null;
  /** Whether the new device reported a descriptor to prefill. */
  readonly reported: boolean;
}) {
  const platformId = useId();
  const osId = useId();
  const problemId = useId();
  return (
    <>
      <MiniAppField htmlFor={platformId}>
        <span>Platform</span>
        <MiniAppSelect
          disabled={disabled}
          id={platformId}
          onChange={(event) =>
            onChange({
              ...draft,
              platform: parseDevicePlatform(event.target.value),
            })
          }
          value={draft.platform ?? ""}
        >
          <option value="">Not specified</option>
          {USER_DEVICE_PLATFORMS.map((platform) => (
            <option key={platform} value={platform}>
              {DEVICE_PLATFORM_LABELS[platform]}
            </option>
          ))}
        </MiniAppSelect>
      </MiniAppField>
      <MiniAppField htmlFor={osId}>
        <span>Operating system (optional)</span>
        <MiniAppInput
          aria-describedby={problem === null ? undefined : problemId}
          aria-invalid={problem === null ? undefined : true}
          disabled={disabled || draft.platform === null}
          id={osId}
          onChange={(event) => onChange({ ...draft, os: event.target.value })}
          placeholder="e.g. iOS 19 or Windows 11"
          value={draft.os}
        />
      </MiniAppField>
      {problem !== null && (
        <MiniAppStatus id={problemId} role="alert" tone="error">
          {problem}
        </MiniAppStatus>
      )}
      <MiniAppStatus>
        {reported
          ? "The new device reported this. Correct it if it is wrong."
          : "The new device did not report its platform."}{" "}
        Only your own devices can read it.
      </MiniAppStatus>
    </>
  );
}
