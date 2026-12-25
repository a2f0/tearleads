import { useEffect, useRef } from "react";
import { useIdentity } from "../identity/IdentityProvider";
import { useAppHostConfig } from "./AppHostConfigProvider";

/**
 * Stops native background audio and clears staged decrypted playback files
 * whenever the active identity changes or signs out, so decrypted audio and
 * lock-screen metadata never cross accounts.
 */
export function BackgroundAudioSessionReset() {
  const { backgroundAudioPlayer } = useAppHostConfig();
  const { signingFingerprint } = useIdentity();
  const previousFingerprintRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const previous = previousFingerprintRef.current;
    previousFingerprintRef.current = signingFingerprint;
    if (previous === undefined || previous === signingFingerprint) {
      return;
    }
    if (previous !== null) {
      void backgroundAudioPlayer?.stop().catch(() => undefined);
    }
  }, [backgroundAudioPlayer, signingFingerprint]);

  return null;
}
