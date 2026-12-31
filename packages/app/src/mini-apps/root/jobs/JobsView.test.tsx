import "../../../../test/helpers/msw/server";
import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, within } from "@testing-library/react";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  clickRootToolbarButton,
  renderRootWithSession,
} from "../../../../test/helpers/root/renderRootConsole";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("jobs list their schedules and health, and a job opens its runs and a run its output", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    fireEvent.click(view.getByRole("button", { name: "Jobs" }));
    const jobs = await view.findByRole("table", { name: "Scheduled jobs" });
    await within(jobs).findByText("Storage maintenance");
    expect(within(jobs).getByText("Every minute")).toBeTruthy();
    expect(within(jobs).getByText("Late")).toBeTruthy();
    expect(within(jobs).getByText("Failing")).toBeTruthy();

    fireEvent.click(
      within(jobs).getByRole("button", { name: "Storage maintenance" }),
    );
    await view.findByRole("heading", { name: "Storage maintenance" });
    expect(view.getByText("0 * * * *")).toBeTruthy();
    const steps = view.getByRole("table", {
      name: "Storage maintenance steps",
    });
    expect(within(steps).getByText("1. Blob garbage collection")).toBeTruthy();
    const history = view.getByRole("table", { name: "Run history" });
    await within(history).findByText("Failed: blobGarbageCollection");
    expect(within(history).getByText("Succeeded")).toBeTruthy();
    expect(within(history).getByText("850 ms")).toBeTruthy();

    fireEvent.change(view.getByRole("combobox", { name: "Runs to list" }), {
      target: { value: "failed" },
    });
    await within(history).findByText("Failed: blobGarbageCollection");
    expect(within(history).queryByText("850 ms")).toBeNull();

    fireEvent.click(within(history).getAllByRole("button")[0] as HTMLElement);
    await view.findByRole("heading", { name: "Job run" });
    const stepResults = await view.findByRole("table", { name: "Steps" });
    expect(
      within(stepResults).getByText("Error: bucket unavailable"),
    ).toBeTruthy();
    expect(within(stepResults).getByText("deleted 4")).toBeTruthy();
    expect(view.getByLabelText("Run output").textContent).toContain(
      "11:00:01.250 ERROR [blobGarbageCollection] blobGarbageCollection failed: Error: bucket unavailable",
    );
    expect(
      view.getByText(
        "2 more line(s) were dropped once the output reached its cap.",
      ),
    ).toBeTruthy();

    await clickRootToolbarButton(view, "Back");
    await view.findByRole("table", { name: "Run history" });
  } finally {
    restore();
  }
});

test("a failed jobs lookup shows its error, and refresh recovers", async () => {
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const listJobs = spyOn(tearleads.root, "listJobs");
  listJobs.mockResolvedValueOnce({
    message: "Jobs temporarily unavailable",
    ok: false,
    status: 500,
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Jobs" }));
    await view.findByText("Jobs temporarily unavailable");
    await clickRootToolbarButton(view, "Refresh");
    const jobs = await view.findByRole("table", { name: "Scheduled jobs" });
    await within(jobs).findByText("Billing maintenance");
    expect(view.queryByText("Jobs temporarily unavailable")).toBeNull();
  } finally {
    listJobs.mockRestore();
    restore();
  }
});

test("a job the server no longer lists says so once, without a second error for its runs", async () => {
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const listJobs = spyOn(tearleads.root, "listJobs");
  const listJobRuns = spyOn(tearleads.root, "listJobRuns");
  try {
    fireEvent.click(view.getByRole("button", { name: "Jobs" }));
    const jobs = await view.findByRole("table", { name: "Scheduled jobs" });
    await within(jobs).findByText("Storage maintenance");
    // The job is retired between the listing and opening it.
    listJobs.mockResolvedValue({
      data: { generatedAt: "2026-12-04T11:30:00.000Z", jobs: [] },
      ok: true,
    });
    listJobRuns.mockResolvedValue({
      message: "Job not found",
      ok: false,
      status: 404,
    });
    fireEvent.click(
      within(jobs).getByRole("button", { name: "Storage maintenance" }),
    );
    await view.findByText("No scheduled job is named storage-maintenance.");
    expect(view.queryByText("Job not found")).toBeNull();
  } finally {
    listJobs.mockRestore();
    listJobRuns.mockRestore();
    restore();
  }
});
