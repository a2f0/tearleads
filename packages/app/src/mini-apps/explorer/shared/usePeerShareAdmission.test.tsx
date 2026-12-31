import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { cloneElement } from "react";
import {
  panelElement,
  type ShareWithUser,
} from "../../../../test/helpers/explorer/containerInfoPanelKit";
import { renderInfoPage } from "../../../../test/helpers/explorer/infoPage";
import * as identityLinks from "../../../providers/identity-links/useIdentityLinks";
import * as peerPane from "../../../shell/pane/dual-pane";
import { EXPLORER_LABELS } from "../labels";
import { usePeerShareAdmission } from "./usePeerShareAdmission";

type Explorer = Parameters<typeof usePeerShareAdmission>[0];

afterEach(() => {
  cleanup();
  mock.restore();
});

/**
 * Presses "Share With Peer" in the folder's info. Bob is in the other pane, which
 * has published `peerLink`. The link names `linkNames`.
 */
async function shareWithPeer(peerLink: string | null, linkNames: string) {
  const steps: unknown[] = [];
  spyOn(peerPane, "usePeerUserId").mockReturnValue("user-bob");
  spyOn(peerPane, "usePeerIdentityLink").mockReturnValue(peerLink);
  spyOn(identityLinks, "useIdentityLinks").mockReturnValue({
    verifyLink: async (link: string) => {
      steps.push(["verified", link]);
      return { userId: linkNames };
    },
  } as unknown as ReturnType<typeof identityLinks.useIdentityLinks>);
  const shareWithUser: ShareWithUser = async (...share) => {
    steps.push(["shared", ...share]);
    return true;
  };
  const admission = renderHook(() =>
    usePeerShareAdmission({ shareWithUser } as unknown as Explorer),
  );
  const view = renderInfoPage(
    cloneElement(panelElement(admission.result.current.shareWithUser), {
      canShareWithPeer: true,
      peerUserId: "user-bob",
    }),
  );
  await waitFor(() => expect(view.getByText("Local Details")).toBeTruthy());
  fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.containerInfoShareToPeerAction,
    }),
  );
  return { steps, view };
}

const SHARED = ["shared", "container-1", "user-bob", "write"];

test("the peer's link is verified before the folder is shared with them", async () => {
  const { steps } = await shareWithPeer("link-of-bob", "user-bob");
  await waitFor(() =>
    expect(steps).toEqual([["verified", "link-of-bob"], SHARED]),
  );
});

test("a peer without a published link is left to the engine's check", async () => {
  const { steps } = await shareWithPeer(null, "unused");
  await waitFor(() => expect(steps).toEqual([SHARED]));
});

test("a link that names somebody else shares nothing", async () => {
  const { steps, view } = await shareWithPeer("link-of-carol", "user-carol");
  await waitFor(() =>
    expect(
      view.getByText(EXPLORER_LABELS.containerInfoShareToPeerFailure),
    ).toBeTruthy(),
  );
  expect(steps).toEqual([["verified", "link-of-carol"]]);
});
