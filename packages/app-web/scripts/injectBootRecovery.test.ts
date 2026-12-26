import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BOOT_RECOVERY_ENTRY_FLAG,
  BOOT_RECOVERY_RELOAD_DELAY_MS,
  BOOT_RECOVERY_SCRIPT_PATH,
  BOOT_RECOVERY_SCRIPT_TAG,
  BOOT_RECOVERY_STORAGE_KEY,
  createBootRecoverySource,
  injectBootRecovery,
  injectBootRecoveryHtml,
} from "./injectBootRecovery";

interface FakeElement {
  readonly attributes: Map<string, string>;
  readonly children: FakeElement[];
  readonly listeners: Map<string, (() => void)[]>;
  readonly style: Partial<CSSStyleDeclaration>;
  readonly tagName: string;
  textContent: string;
  type: string;
  addEventListener: (event: string, listener: () => void) => void;
  appendChild: (child: FakeElement) => FakeElement;
  click: () => void;
  dispatch: (event: string) => void;
  setAttribute: (name: string, value: string) => void;
}

function createFakeElement(tagName: string): FakeElement {
  const attributes = new Map<string, string>();
  const children: FakeElement[] = [];
  const listeners = new Map<string, (() => void)[]>();
  const style: Partial<CSSStyleDeclaration> = {};
  const element: FakeElement = {
    attributes,
    children,
    listeners,
    style,
    tagName,
    textContent: "",
    type: "",
    addEventListener(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    click() {
      element.dispatch("click");
    },
    dispatch(event) {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    },
    setAttribute(name, value) {
      attributes.set(name, value);
    },
  };
  return element;
}

interface StorageLike {
  getItem: (key: string) => string | null;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
}

function createMemoryStorage(
  initial: Record<string, string> = {},
): StorageLike & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function runBootRecovery(options?: {
  readonly entryLoaded?: boolean;
  readonly readyState?: "complete" | "interactive";
  readonly sessionStorage?: StorageLike | (() => StorageLike);
}) {
  const root = createFakeElement("div");
  const body = createFakeElement("body");
  const entryScript = createFakeElement("script");
  const windowListeners = new Map<string, (() => void)[]>();
  const timers: { readonly callback: () => void; readonly ms: number }[] = [];
  let reloadCount = 0;

  const fakeGlobal: Record<string, unknown> = {};
  if (options?.entryLoaded) {
    fakeGlobal[BOOT_RECOVERY_ENTRY_FLAG] = true;
  }

  const defaultStorage = createMemoryStorage();
  const fakeWindow: Record<string, unknown> = {
    addEventListener(event: string, listener: () => void) {
      windowListeners.set(event, [
        ...(windowListeners.get(event) ?? []),
        listener,
      ]);
    },
    location: {
      reload() {
        reloadCount += 1;
      },
    },
  };
  Object.defineProperty(fakeWindow, "sessionStorage", {
    configurable: true,
    get() {
      if (typeof options?.sessionStorage === "function") {
        return options.sessionStorage();
      }
      return options?.sessionStorage ?? defaultStorage;
    },
  });

  const fakeDocument = {
    body,
    createElement: (tag: string) => createFakeElement(tag),
    getElementById: (id: string) => (id === "root" ? root : null),
    querySelector: (selector: string) =>
      selector === 'script[type="module"]' ? entryScript : null,
    readyState: options?.readyState ?? "interactive",
  };

  const fakeSetTimeout = (callback: () => void, ms: number) => {
    timers.push({ callback, ms });
    return timers.length;
  };

  new Function(
    "globalThis",
    "window",
    "document",
    "setTimeout",
    createBootRecoverySource(),
  )(fakeGlobal, fakeWindow, fakeDocument, fakeSetTimeout);

  return {
    defaultStorage,
    entryScript,
    fakeGlobal,
    fireWindowLoad() {
      for (const listener of windowListeners.get("load") ?? []) {
        listener();
      }
    },
    reloadCount: () => reloadCount,
    root,
    timers,
  };
}

test("injectBootRecoveryHtml adds the deferred script tag before </head> idempotently", () => {
  const shell =
    '<html><head><title>App</title></HEAD><body><script type="module" src="/chunk-a.js"></script></body></html>';
  const injected = injectBootRecoveryHtml(shell);
  expect(injected).toBe(
    `<html><head><title>App</title>${BOOT_RECOVERY_SCRIPT_TAG}</head><body><script type="module" src="/chunk-a.js"></script></body></html>`,
  );
  expect(injectBootRecoveryHtml(injected)).toBe(injected);
  expect(() => injectBootRecoveryHtml("<html><body></body></html>")).toThrow(
    "No </head> found",
  );
});

test("injectBootRecovery writes dist/boot-recovery.js and updates dist/index.html", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "tearleads-boot-recovery-"));
  const distDir = join(tempDir, "dist");
  const distUrl = pathToFileURL(`${distDir}/`);
  try {
    await expect(injectBootRecovery(distUrl)).rejects.toThrow(
      "dist/index.html not found",
    );
    await mkdir(distDir, { recursive: true });
    await writeFile(
      join(distDir, "index.html"),
      '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    );
    await injectBootRecovery(distUrl);
    const html = await readFile(join(distDir, "index.html"), "utf8");
    const script = await readFile(join(distDir, "boot-recovery.js"), "utf8");
    expect(html).toContain(BOOT_RECOVERY_SCRIPT_TAG);
    expect(script).toBe(createBootRecoverySource());
    expect(() => new Function(script)).not.toThrow();
    expect(BOOT_RECOVERY_SCRIPT_PATH).toBe("/boot-recovery.js");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("first module script failure marks sessionStorage and reloads once after 2000ms", () => {
  const harness = runBootRecovery();
  harness.entryScript.dispatch("error");
  // A subsequent window load event must not treat the same failure as a second attempt.
  harness.fireWindowLoad();

  expect(harness.defaultStorage.data.get(BOOT_RECOVERY_STORAGE_KEY)).toBe("1");
  expect(harness.reloadCount()).toBe(0);
  expect(harness.root.children).toEqual([]);
  expect(harness.timers.map((timer) => timer.ms)).toEqual([
    BOOT_RECOVERY_RELOAD_DELAY_MS,
  ]);

  harness.timers[0]?.callback();
  expect(harness.reloadCount()).toBe(1);
});

test("first failure missed before script error still triggers on window load or complete readyState", () => {
  const loadHarness = runBootRecovery();
  loadHarness.fireWindowLoad();
  expect(loadHarness.defaultStorage.data.get(BOOT_RECOVERY_STORAGE_KEY)).toBe(
    "1",
  );
  expect(loadHarness.timers).toHaveLength(1);

  const completeHarness = runBootRecovery({ readyState: "complete" });
  expect(
    completeHarness.defaultStorage.data.get(BOOT_RECOVERY_STORAGE_KEY),
  ).toBe("1");
  expect(completeHarness.timers).toHaveLength(1);
});

test("second failure renders an accessible inline-styled alert instead of looping", () => {
  const storage = createMemoryStorage({ [BOOT_RECOVERY_STORAGE_KEY]: "1" });
  const harness = runBootRecovery({ sessionStorage: storage });
  harness.entryScript.dispatch("error");

  expect(harness.timers).toEqual([]);
  expect(harness.reloadCount()).toBe(0);
  expect(harness.root.children).toHaveLength(1);

  const alert = harness.root.children[0];
  expect(alert?.attributes.get("role")).toBe("alert");
  expect(alert?.style.display).toBe("flex");
  expect(alert?.children[0]?.textContent).toContain("Updating Tearleads...");
  expect(alert?.children[0]?.textContent).toContain("Try again");

  const button = alert?.children[1];
  expect(button?.tagName).toBe("button");
  expect(button?.type).toBe("button");
  expect(button?.textContent).toBe("Try again");

  button?.click();
  expect(storage.data.has(BOOT_RECOVERY_STORAGE_KEY)).toBe(false);
  expect(harness.reloadCount()).toBe(1);
});

test("SecurityError from sessionStorage skips reload and renders the alert fallback", () => {
  const securityError = () => {
    const error = new Error("Storage disabled");
    error.name = "SecurityError";
    return error;
  };
  for (const sessionStorage of [
    () => {
      throw securityError();
    },
    {
      getItem: () => null,
      removeItem: () => {
        throw securityError();
      },
      setItem: () => {
        throw securityError();
      },
    },
  ]) {
    const harness = runBootRecovery({ sessionStorage });
    harness.fireWindowLoad();

    expect(harness.timers).toEqual([]);
    expect(harness.reloadCount()).toBe(0);
    const alert = harness.root.children[0];
    expect(alert?.attributes.get("role")).toBe("alert");
    expect(alert?.children[0]?.textContent).toContain("Updating Tearleads...");
    // Clicking Try again still reloads even when removeItem throws.
    alert?.children[1]?.click();
    expect(harness.reloadCount()).toBe(1);
  }
});

test("recovery is suppressed when __tearleadsEntryLoaded is already true", () => {
  const harness = runBootRecovery({ entryLoaded: true });
  harness.entryScript.dispatch("error");
  harness.fireWindowLoad();

  expect(harness.timers).toEqual([]);
  expect(harness.reloadCount()).toBe(0);
  expect(harness.defaultStorage.data.size).toBe(0);
  expect(harness.root.children).toEqual([]);
});

test("delayed reload cancels if __tearleadsEntryLoaded becomes true before the timer fires", () => {
  const harness = runBootRecovery();
  harness.entryScript.dispatch("error");
  expect(harness.timers).toHaveLength(1);
  harness.fakeGlobal[BOOT_RECOVERY_ENTRY_FLAG] = true;
  harness.timers[0]?.callback();
  expect(harness.reloadCount()).toBe(0);
});

test("processEnvShim marks __tearleadsEntryLoaded and clears the boot-recovery storage key", async () => {
  const storage = createMemoryStorage({ [BOOT_RECOVERY_STORAGE_KEY]: "1" });
  const originalFlag: unknown = Reflect.get(
    globalThis,
    BOOT_RECOVERY_ENTRY_FLAG,
  );
  const originalStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  Reflect.deleteProperty(globalThis, BOOT_RECOVERY_ENTRY_FLAG);
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: storage,
  });
  try {
    await import(`../src/processEnvShim.ts?boot-recovery-test=${Date.now()}`);
    expect(Reflect.get(globalThis, BOOT_RECOVERY_ENTRY_FLAG)).toBe(true);
    expect(storage.data.has(BOOT_RECOVERY_STORAGE_KEY)).toBe(false);
  } finally {
    if (originalFlag === undefined) {
      Reflect.deleteProperty(globalThis, BOOT_RECOVERY_ENTRY_FLAG);
    } else {
      Reflect.set(globalThis, BOOT_RECOVERY_ENTRY_FLAG, originalFlag);
    }
    if (originalStorage) {
      Object.defineProperty(globalThis, "sessionStorage", originalStorage);
    } else {
      Reflect.deleteProperty(globalThis, "sessionStorage");
    }
  }
});
