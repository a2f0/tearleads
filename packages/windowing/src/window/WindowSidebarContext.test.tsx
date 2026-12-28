import { afterEach, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { type ReactNode, useMemo, useState } from "react";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
  WindowSidebarProvider,
} from "./WindowSidebarContext";

afterEach(() => cleanup());

function SidebarRegistration({
  enabled,
  label,
}: {
  enabled: boolean;
  label: string;
}) {
  const { setSidebar } = useWindowSidebar();
  const sidebar = useMemo(() => <span>{label}</span>, [label]);
  useRegisteredWindowSidebar({ enabled, setSidebar, sidebar });

  return null;
}

function SidebarRegistrationRecorder({
  calls,
  label,
}: {
  calls: string[];
  label: string;
}) {
  const sidebar = useMemo(() => <span>{label}</span>, [label]);
  useRegisteredWindowSidebar({
    setSidebar: (node) => {
      calls.push(node === null ? "clear" : "set");
    },
    sidebar,
  });

  return null;
}

function SidebarOutput() {
  const { sidebar } = useWindowSidebar();
  return <div>{sidebar}</div>;
}

function DisabledRegistrationHarness() {
  return (
    <WindowSidebarProvider>
      <SidebarRegistration enabled label="Active sidebar" />
      <SidebarRegistration enabled={false} label="Disabled sidebar" />
      <SidebarOutput />
    </WindowSidebarProvider>
  );
}

function SidebarHarness({
  enabled,
  label = "Registered sidebar",
}: {
  enabled: boolean;
  label?: string;
}) {
  return (
    <WindowSidebarProvider>
      <SidebarRegistration enabled={enabled} label={label} />
      <SidebarOutput />
    </WindowSidebarProvider>
  );
}

test("registered window sidebar updates and clears itself when disabled", async () => {
  const view = render(<SidebarHarness enabled label="First sidebar" />);

  await waitFor(() => {
    expect(view.getByText("First sidebar")).toBeTruthy();
  });

  view.rerender(<SidebarHarness enabled label="Updated sidebar" />);

  await waitFor(() => {
    expect(view.queryByText("First sidebar")).toBeNull();
    expect(view.getByText("Updated sidebar")).toBeTruthy();
  });

  view.rerender(<SidebarHarness enabled={false} label="Updated sidebar" />);

  await waitFor(() => {
    expect(view.queryByText("Updated sidebar")).toBeNull();
  });
});

test("disabled window sidebar registration does not clear another active sidebar", async () => {
  const view = render(<DisabledRegistrationHarness />);

  await waitFor(() => {
    expect(view.getByText("Active sidebar")).toBeTruthy();
    expect(view.queryByText("Disabled sidebar")).toBeNull();
  });
});

test("registered window sidebar updates without clearing between values", async () => {
  const calls: string[] = [];
  const view = render(
    <SidebarRegistrationRecorder calls={calls} label="First sidebar" />,
  );

  await waitFor(() => {
    expect(calls).toEqual(["set"]);
  });

  view.rerender(
    <SidebarRegistrationRecorder calls={calls} label="Updated sidebar" />,
  );

  await waitFor(() => {
    expect(calls).toEqual(["set", "set"]);
  });
});

function GateToAppHarness({
  onRegisterUnlock,
}: {
  onRegisterUnlock: (unlock: () => void) => void;
}) {
  const [blocking, setBlocking] = useState(true);
  onRegisterUnlock(() => setBlocking(false));
  return (
    <WindowSidebarProvider>
      <GateShell blocking={blocking}>
        <ReadyApp />
      </GateShell>
      <SidebarOutput />
    </WindowSidebarProvider>
  );
}

function GateShell({
  blocking,
  children,
}: {
  blocking: boolean;
  children: ReactNode;
}) {
  const { setSidebar } = useWindowSidebar();
  const loadingSidebar = useMemo(() => <span>Loading sidebar</span>, []);
  useRegisteredWindowSidebar({
    enabled: blocking,
    setSidebar,
    sidebar: loadingSidebar,
  });

  if (blocking) {
    return <div>Loading content</div>;
  }
  return <>{children}</>;
}

function ReadyApp() {
  const { setSidebar } = useWindowSidebar();
  const appSidebar = useMemo(() => <span>App sidebar</span>, []);
  useRegisteredWindowSidebar({ setSidebar, sidebar: appSidebar });

  return <button type="button">Today</button>;
}

test("handoff from a parent gate sidebar to a child sidebar updates synchronously before observers see the child content", async () => {
  let unlockGate: (() => void) | null = null;
  const view = render(
    <GateToAppHarness
      onRegisterUnlock={(unlock) => {
        unlockGate = unlock;
      }}
    />,
  );
  await waitFor(() => {
    expect(view.getByText("Loading sidebar")).toBeTruthy();
  });

  // Mirror @testing-library/react's waitFor MutationObserver callback during a
  // real async transition (outside act, like SystemBootstrap completing): the
  // instant the child's "Today" control appears in the DOM, the sidebar must
  // already have swapped from the parent gate's loading sidebar to the child's
  // sidebar (not a macrotask later in a passive useEffect).
  const observedAtReadyMount: string[] = [];
  const observer = new MutationObserver(() => {
    if (
      observedAtReadyMount.length === 0 &&
      view.queryByRole("button", { name: "Today" }) !== null
    ) {
      observedAtReadyMount.push(view.container.textContent ?? "");
    }
  });
  observer.observe(view.container, { childList: true, subtree: true });

  try {
    setTimeout(() => unlockGate?.(), 0);
    await waitFor(() => {
      expect(observedAtReadyMount.length).toBeGreaterThan(0);
    });
  } finally {
    observer.disconnect();
  }

  expect(observedAtReadyMount[0]).toContain("App sidebar");
  expect(observedAtReadyMount[0]).not.toContain("Loading sidebar");
});
