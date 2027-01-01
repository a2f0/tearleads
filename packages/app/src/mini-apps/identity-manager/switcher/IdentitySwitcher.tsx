import { useMemo } from "react";
import {
  IdentificationCardIcon,
  PlusIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import { compactIdentifier } from "../sessions/IdentityManagerSessionDisplay";
import type { IdentitySwitcherState } from "./useIdentitySwitcher";

export function IdentitySwitcher({
  switcher,
}: {
  switcher: IdentitySwitcherState;
}) {
  const options = useMemo(
    () =>
      switcher.identities.map((identity) => ({
        icon: (
          <IdentificationCardIcon
            aria-hidden="true"
            className="mini-app-select-menu-icon"
            focusable="false"
            size={16}
            weight="regular"
          />
        ),
        id: identity.signingFingerprint,
        label: compactIdentifier(identity.signingFingerprint),
      })),
    [switcher.identities],
  );

  if (!switcher.available) {
    return null;
  }

  return (
    <div className="identity-manager-switcher">
      <MiniAppSelectMenu
        ariaLabel="Identities"
        disabled={switcher.busy}
        footerAction={{
          disabled: switcher.busy,
          icon: PlusIcon,
          label: switcher.busy ? "Creating identity..." : "New Identity",
          onSelect: () => {
            void switcher.createIdentity();
          },
        }}
        onChange={(signingFingerprint) => {
          void switcher.selectIdentity(signingFingerprint);
        }}
        options={options}
        placeholder="Identities"
        value={switcher.activeIdentityId ?? ""}
      />
      {switcher.switching && (
        <MiniAppStatus busy>Changing identity...</MiniAppStatus>
      )}
      {switcher.error && (
        <MiniAppStatus role="alert" tone="error">
          {switcher.error}
        </MiniAppStatus>
      )}
    </div>
  );
}
