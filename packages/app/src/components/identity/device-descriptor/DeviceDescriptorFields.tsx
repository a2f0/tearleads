import { USER_DEVICE_PLATFORMS } from "@tearleads/crypto";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";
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
  reported,
}: {
  readonly disabled: boolean;
  readonly draft: DeviceDescriptorDraft;
  readonly onChange: (draft: DeviceDescriptorDraft) => void;
  /** Whether the new device reported a descriptor to prefill. */
  readonly reported: boolean;
}) {
  const platformId = useId();
  const osId = useId();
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
          disabled={disabled || draft.platform === null}
          id={osId}
          maxLength={MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES}
          onChange={(event) => onChange({ ...draft, os: event.target.value })}
          placeholder="e.g. iOS 19 or Windows 11"
          value={draft.os}
        />
      </MiniAppField>
      <MiniAppStatus>
        {reported
          ? "The new device reported this. Correct it if it is wrong."
          : "The new device did not report its platform."}{" "}
        Only your own devices can read it.
      </MiniAppStatus>
    </>
  );
}
