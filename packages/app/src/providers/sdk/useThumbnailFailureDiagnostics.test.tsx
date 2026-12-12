import { afterEach, expect, test } from "bun:test";
import type { ThumbnailDraw } from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import type {
  AppDiagnostics,
  ThumbnailFailureInput,
} from "../../host/AppDiagnostics";
import { useThumbnailFailureDiagnostics } from "./useThumbnailFailureDiagnostics";

afterEach(cleanup);

const facts = {
  elapsedMs: 1_400,
  sourceBytes: 3_300_000,
  sourceType: "application/pdf",
  trigger: "backfill",
} as const;
const failure = new Error("canvas gone");
const draws: ThumbnailDraw[] = [
  {
    ...facts,
    outcome: "drawn",
    renderMs: 1_000,
    storeMs: 400,
    thumbnailBytes: 40_000,
    thumbnailType: "image/webp",
  },
  { ...facts, errorName: null, outcome: "refused", reason: "password-pdf" },
  { ...facts, error: failure, outcome: "failed", stage: "render" },
];

function fakeDraws() {
  const listeners = new Set<(draw: ThumbnailDraw) => void>();
  let subscriptions = 0;
  return {
    subscribeDraws: (listener: (draw: ThumbnailDraw) => void) => {
      subscriptions += 1;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: () => {
      for (const draw of draws)
        for (const listener of listeners) listener(draw);
    },
    get listeners() {
      return listeners.size;
    },
    get subscriptions() {
      return subscriptions;
    },
  };
}

function Probe(props: {
  source: ReturnType<typeof fakeDraws>;
  diagnostics: AppDiagnostics | undefined;
}) {
  useThumbnailFailureDiagnostics(
    { subscribeDraws: props.source.subscribeDraws },
    props.diagnostics,
  );
  return null;
}

test("only failed draws reach host diagnostics, until unmount", () => {
  const source = fakeDraws();
  const reported: ThumbnailFailureInput[] = [];
  const view = render(
    <Probe
      source={source}
      diagnostics={{
        addBreadcrumb: () => {},
        captureError: () => {},
        reportThumbnailFailure: (input) => reported.push(input),
      }}
    />,
  );

  source.emit();
  // Drawn and refused sources describe the user's files, not a fault.
  expect(reported).toEqual([{ ...facts, error: failure, stage: "render" }]);

  view.unmount();
  expect(source.listeners).toBe(0);
});

test("without a thumbnail reporter nothing subscribes", () => {
  const source = fakeDraws();
  render(<Probe source={source} diagnostics={undefined} />);
  render(
    <Probe
      source={source}
      diagnostics={{ addBreadcrumb: () => {}, captureError: () => {} }}
    />,
  );
  expect(source.subscriptions).toBe(0);
});
