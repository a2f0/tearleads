import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  interact,
  openIdentityManagerForPane,
} from "../../test/helpers/dual-pane/dualPaneCore";
import { requestPath } from "../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleQuiet,
} from "../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/paneTestUtils";
import {
  API_ORIGIN,
  createAccount,
  type Install,
  installConfig,
  logOut,
  sentSince,
  signedIn,
  storedDevice,
  TIMEOUT,
} from "../../test/helpers/removedInstallKit";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

interface ListedSession {
  readonly deviceId?: string | null;
  readonly isCurrent: boolean;
}

async function listSessions(install: Install): Promise<ListedSession[]> {
  const response = await fetch(`${API_ORIGIN}/auth/sessions`, {
    headers: {
      authorization: `Bearer ${install.sdk().session.snapshot.authToken}`,
    },
  });
  const body = (await response.json()) as { sessions: ListedSession[] };
  return body.sessions;
}

test(
  "a sign-in after an enrollment without an answer belongs to the device that was enrolled",
  async () => {
    // From the next install's enrollment on, the API acts and nobody hears of it.
    let answers: "all" | "until-enrollment" | "none" = "all";
    useTestApiAppHandlers({
      rewriteResponse: async (request, response) => {
        if (!requestPath(request.url).startsWith("/auth/device-state")) {
          return response;
        }
        if (request.method === "PUT" && answers === "until-enrollment") {
          answers = "none";
        }
        return answers === "none"
          ? new Response(null, { status: 503 })
          : response;
      },
    });
    const created = renderLifecyclePane(installConfig("created", false));
    const seedPhrase = await createAccount(created);
    const firstDevice = await storedDevice(created);

    const enrolledAt = listProxiedApiRequests().length;
    answers = "until-enrollment";
    const restored = renderLifecyclePane(installConfig("restored", false));
    const onboarding = within(restored.pane);
    fireEvent.click(
      await onboarding.findByRole("button", { name: "Restore identity" }),
    );
    fireEvent.change(
      onboarding.getByRole("textbox", { name: "Recovery passphrase" }),
      { target: { value: seedPhrase } },
    );
    fireEvent.click(
      onboarding.getByRole("button", { name: "Restore from passphrase" }),
    );
    await waitFor(() => expect(signedIn(restored)).toBe(true), TIMEOUT);
    await waitForLifecycleQuiet();
    expect(sentSince(enrolledAt, "PUT", "/auth/device-state")).toHaveLength(1);
    const pending = await storedDevice(restored);
    expect(pending?.status).toBe("pending");
    await logOut(restored);

    answers = "all";
    const window = await openIdentityManagerForPane(restored.pane);
    await interact(() => {
      const [login] = within(window).getAllByRole("button", { name: "Login" });
      if (!login) throw new Error("Expected a way to sign in.");
      fireEvent.click(login);
    });
    await waitFor(() => expect(signedIn(restored)).toBe(true), TIMEOUT);
    await waitForLifecycleQuiet();
    expect(await storedDevice(restored)).toMatchObject({
      deviceId: pending?.deviceId,
      status: "enrolled",
    });
    const sessions = await listSessions(restored);
    expect(
      sessions.map(({ deviceId, isCurrent }) => ({ deviceId, isCurrent })),
    ).toEqual([
      { deviceId: pending?.deviceId, isCurrent: true },
      { deviceId: firstDevice?.deviceId, isCurrent: false },
    ]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
