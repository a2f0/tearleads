import type { FinishDevicePairingOutcome } from "@tearleads/client-sdk";
import { formatShortDisplayId } from "@tearleads/client-sdk/engine-workflows";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useId,
  useRef,
  useState,
} from "react";
import { CheckCircleIcon, XIcon } from "../../components/icons/themedIcons";
import { ApproveDevicePairingFlow } from "../../components/identity/device-pairing/ApproveDevicePairingFlow";
import {
  type PairedDeviceResult,
  PairThisDevicePanel,
} from "../../components/identity/device-pairing/PairThisDevicePanel";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../components/mini-app/MiniAppLayout";
import type { CompleteDevicePairingOptions } from "../../providers/identity/IdentityProvider";
import type { PairDeviceDirection, PairDeviceState } from "./pairDeviceState";
import "./PairDeviceDialog.css";

const DIRECTION_TABS: ReadonlyArray<{
  readonly id: PairDeviceDirection;
  readonly label: string;
}> = [
  { id: "approve", label: "Pair another device" },
  { id: "pair-this-device", label: "Pair this device" },
];

function directionTabId(idPrefix: string, id: PairDeviceDirection): string {
  return `${idPrefix}-${id}-tab`;
}

function directionPanelId(idPrefix: string, id: PairDeviceDirection): string {
  return `${idPrefix}-${id}-panel`;
}

function DirectionTabs({
  activeDirection,
  disabled,
  idPrefix,
  onSelect,
}: {
  readonly activeDirection: PairDeviceDirection;
  readonly disabled: boolean;
  readonly idPrefix: string;
  readonly onSelect: (direction: PairDeviceDirection) => void;
}) {
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      const lastIndex = DIRECTION_TABS.length - 1;
      const currentIndex = DIRECTION_TABS.findIndex(
        (tab) => tab.id === activeDirection,
      );
      let nextIndex: number;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
          nextIndex = currentIndex >= lastIndex ? 0 : currentIndex + 1;
          break;
        case "ArrowLeft":
        case "ArrowUp":
          nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = lastIndex;
          break;
        default:
          return;
      }
      const nextTab = DIRECTION_TABS[nextIndex];
      if (!nextTab) return;
      event.preventDefault();
      onSelect(nextTab.id);
      document.getElementById(directionTabId(idPrefix, nextTab.id))?.focus();
    },
    [activeDirection, disabled, idPrefix, onSelect],
  );

  return (
    <div
      aria-label="Pairing direction"
      className="pair-device-direction-tabs"
      role="tablist"
    >
      {DIRECTION_TABS.map((tab) => {
        const isSelected = tab.id === activeDirection;
        return (
          <MiniAppButton
            aria-controls={
              isSelected ? directionPanelId(idPrefix, tab.id) : undefined
            }
            aria-selected={isSelected}
            className="pair-device-direction-tab"
            disabled={disabled && !isSelected}
            id={directionTabId(idPrefix, tab.id)}
            key={tab.id}
            onClick={() => {
              if (!disabled) onSelect(tab.id);
            }}
            onKeyDown={handleKeyDown}
            role="tab"
            tabIndex={isSelected ? 0 : -1}
            type="button"
          >
            {tab.label}
          </MiniAppButton>
        );
      })}
    </div>
  );
}

function PairedThisDeviceView({
  deviceId,
  localIdentitySwitchingAvailable,
  onClose,
  switchedFromIdentity,
}: {
  readonly deviceId: string;
  readonly localIdentitySwitchingAvailable: boolean;
  readonly onClose: () => void;
  readonly switchedFromIdentity: boolean;
}) {
  return (
    <div className="device-pairing-success">
      <span className="device-pairing-success-icon" aria-hidden="true">
        <CheckCircleIcon size={36} weight="light" />
      </span>
      <MiniAppStatus>
        This device ({formatShortDisplayId(deviceId)}) is now paired and signed
        in.
      </MiniAppStatus>
      {switchedFromIdentity && localIdentitySwitchingAvailable && (
        <MiniAppStatus>
          Your previous identity remains saved in Identity Manager.
        </MiniAppStatus>
      )}
      <MiniAppActions>
        <MiniAppButton onClick={onClose} type="button">
          Done
        </MiniAppButton>
      </MiniAppActions>
    </div>
  );
}

function shouldShowDirectionTabs(
  state: Exclude<PairDeviceState, { readonly status: "closed" }>,
  canApprove: boolean,
): boolean {
  if (state.status !== "open") return false;
  if (canApprove) return true;
  return (
    state.direction === "pair-this-device" &&
    state.completing &&
    state.startingAuthenticated
  );
}

function dialogHeading(
  state: Exclude<PairDeviceState, { readonly status: "closed" }>,
  showTabs: boolean,
): string {
  if (state.status === "paired-this-device") return "Device paired";
  return showTabs ? "Pair Device" : "Pair this device";
}

function PairDeviceDialogBody({
  isAuthenticated,
  localIdentitySwitchingAvailable,
  onApprovedOtherDevice,
  onBusyChange,
  onClose,
  onCompleteThisDevicePairing,
  onPairedThisDevice,
  showTabs,
  state,
  tabsIdPrefix,
}: {
  readonly isAuthenticated: boolean;
  readonly localIdentitySwitchingAvailable: boolean;
  readonly onApprovedOtherDevice: (deviceId: string) => void;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly onCompleteThisDevicePairing: (
    pairingId: string,
    signingFingerprint: string,
    options?: CompleteDevicePairingOptions,
  ) => Promise<FinishDevicePairingOutcome>;
  readonly onPairedThisDevice: (result: PairedDeviceResult) => void;
  readonly showTabs: boolean;
  readonly state: Exclude<PairDeviceState, { readonly status: "closed" }>;
  readonly tabsIdPrefix: string;
}) {
  if (state.status === "paired-this-device") {
    return (
      <PairedThisDeviceView
        deviceId={state.deviceId}
        localIdentitySwitchingAvailable={localIdentitySwitchingAvailable}
        onClose={onClose}
        switchedFromIdentity={state.switchedFromIdentity}
      />
    );
  }
  const content =
    state.direction === "approve" ? (
      <ApproveDevicePairingFlow
        defaultScanning
        embedded
        key={state.authorizedIdentity}
        onApproved={onApprovedOtherDevice}
        onBusyChange={onBusyChange}
        onClose={onClose}
      />
    ) : (
      <PairThisDevicePanel
        allowIdentitySwitch
        cancelLabel="Close"
        currentSessionAuthenticated={isAuthenticated}
        embedded
        onBack={onClose}
        onBusyChange={onBusyChange}
        onCompletePairing={onCompleteThisDevicePairing}
        onPaired={onPairedThisDevice}
        registerBackAction={false}
      />
    );

  if (showTabs) {
    return (
      <div
        aria-labelledby={directionTabId(tabsIdPrefix, state.direction)}
        className="pair-device-direction-panel"
        id={directionPanelId(tabsIdPrefix, state.direction)}
        role="tabpanel"
      >
        {content}
      </div>
    );
  }
  return <div className="pair-device-direction-panel">{content}</div>;
}

export function PairDeviceDialog({
  canApprove,
  isAuthenticated,
  localIdentitySwitchingAvailable,
  onApprovedOtherDevice,
  onClose,
  onCompleteThisDevicePairing,
  onPairedThisDevice,
  onSwitchDirection,
  state,
}: {
  readonly canApprove: boolean;
  readonly isAuthenticated: boolean;
  readonly localIdentitySwitchingAvailable: boolean;
  readonly onApprovedOtherDevice: (deviceId: string) => void;
  readonly onClose: () => void;
  readonly onCompleteThisDevicePairing: (
    pairingId: string,
    signingFingerprint: string,
    options?: CompleteDevicePairingOptions,
  ) => Promise<FinishDevicePairingOutcome>;
  readonly onPairedThisDevice: (result: PairedDeviceResult) => void;
  readonly onSwitchDirection: (direction: PairDeviceDirection) => void;
  readonly state: Exclude<PairDeviceState, { readonly status: "closed" }>;
}) {
  const [flowBusy, setFlowBusy] = useState(false);
  const titleId = useId();
  const tabsIdPrefix = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const busy =
    flowBusy ||
    (state.status === "open" &&
      state.direction === "pair-this-device" &&
      state.completing);

  const handleEscape = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  useModalEscapeAndFocusRestore(handleEscape, closeButtonRef);

  const showTabs = shouldShowDirectionTabs(state, canApprove);

  return (
    <MiniAppModalBackdrop
      layer="viewport"
      onContextMenu={(event) => event.stopPropagation()}
      role="presentation"
    >
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <div className="pair-device-dialog">
          <div className="pair-device-dialog-header">
            <h2 className="pair-device-dialog-title" id={titleId}>
              {dialogHeading(state, showTabs)}
            </h2>
            <MiniAppButton
              aria-label="Close Pair Device"
              className="icon-button"
              disabled={busy}
              onClick={onClose}
              ref={closeButtonRef}
              title="Close"
              type="button"
              variant="ghost"
            >
              <XIcon aria-hidden="true" size={18} />
            </MiniAppButton>
          </div>

          {showTabs && state.status === "open" && (
            <DirectionTabs
              activeDirection={state.direction}
              disabled={busy}
              idPrefix={tabsIdPrefix}
              onSelect={onSwitchDirection}
            />
          )}

          <PairDeviceDialogBody
            isAuthenticated={isAuthenticated}
            localIdentitySwitchingAvailable={localIdentitySwitchingAvailable}
            onApprovedOtherDevice={onApprovedOtherDevice}
            onBusyChange={setFlowBusy}
            onClose={onClose}
            onCompleteThisDevicePairing={onCompleteThisDevicePairing}
            onPairedThisDevice={onPairedThisDevice}
            showTabs={showTabs}
            state={state}
            tabsIdPrefix={tabsIdPrefix}
          />
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
