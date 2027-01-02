import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { act, fireEvent, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE } from "../../../src/components/identity/recovery-key/recoveryKeyDisclosure";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { IdentityManager } from "../../../src/mini-apps/identity-manager/IdentityManager";
import { renderInIdentityRuntime } from "./renderInIdentityRuntime";

/** Matches the acknowledgement input's label in every disclosure dialog. */
export const ACKNOWLEDGEMENT_LABEL = new RegExp(
  `Type ${RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE} to continue`,
  "u",
);

/**
 * Presses the button of a disclosure, and types the phrase its dialog asks for
 * before it lets anyone go on.
 */
export function acknowledgeDisclosure(
  view: Pick<RenderResult, "getByLabelText" | "getByRole">,
  action: string,
): void {
  fireEvent.click(view.getByRole("button", { name: action }));
  fireEvent.change(view.getByLabelText(ACKNOWLEDGEMENT_LABEL), {
    target: { value: RECOVERY_KEY_ACKNOWLEDGEMENT_PHRASE },
  });
}

/** Acknowledges a disclosure and goes through with it. */
export async function confirmDisclosure(
  view: Pick<RenderResult, "getByLabelText" | "getByRole">,
  action: string,
  confirm: string,
): Promise<void> {
  acknowledgeDisclosure(view, action);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: confirm }));
  });
}

/** The passphrase that this entropy makes. */
export function testSeedPhrase(entropyByte: number): string {
  return createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(entropyByte),
  );
}

/** Makes the identity of this entropy the current one. */
export async function importTestSeedPhrase(
  tearleads: Tearleads,
  entropyByte: number,
): Promise<string> {
  const seedPhrase = testSeedPhrase(entropyByte);
  await act(async () => {
    await tearleads.identity.importSeedPhrase(seedPhrase);
  });
  return seedPhrase;
}

/**
 * Renders the Identity Manager on its Recovery Key view with a seed-backed
 * identity imported, settled on the hidden (unacknowledged) state.
 */
export async function renderRecoveryKeyView(
  entropyByte: number,
  hostConfig?: AppHostConfig,
  content: ReactNode = <IdentityManager />,
): Promise<{
  readonly seedPhrase: string;
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}> {
  const { tearleads, view } = await renderInIdentityRuntime(
    content,
    hostConfig && { hostConfig },
  );

  // A caller's own content can already be on the section.
  const section = view.queryByRole("button", { name: "Recovery Key" });
  if (section) {
    fireEvent.click(section);
  }

  const seedPhrase = await importTestSeedPhrase(tearleads, entropyByte);
  await view.findByRole("button", { name: "View Recovery Key" });

  return { seedPhrase, tearleads, view };
}
