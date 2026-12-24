import { expect, spyOn, test } from "bun:test";
import { JOB_OUTPUT_LIMITS, JobOutput } from "./jobOutput";

function silenced() {
  const spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

test("captured lines keep their level and step, and still reach the console", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const output = new JobOutput({ now: () => new Date(0) });
    await output.capture("sweep", async () => {
      console.log("scanned", 3, { failed: 0 });
    });
    expect(output.seal()).toEqual({
      lines: [
        {
          at: "1970-01-01T00:00:00.000Z",
          level: "log",
          step: "sweep",
          text: 'scanned 3 {"failed":0}',
        },
      ],
      omittedLines: 0,
    });
    expect(log).toHaveBeenCalledWith("scanned", 3, { failed: 0 });
  } finally {
    log.mockRestore();
  }
});

test("an aggregate error lists its causes", async () => {
  const restore = silenced();
  try {
    const output = new JobOutput();
    await output.capture("gc", async () => {
      console.error(
        new AggregateError(
          [new Error("first"), "second"],
          "Blob maintenance failed",
        ),
      );
    });
    const [line] = output.seal().lines;
    expect(line?.text).toContain("AggregateError: Blob maintenance failed");
    expect(line?.text).toContain("\n  Error: first");
    expect(line?.text).toContain("\n  second");
  } finally {
    restore();
  }
});

test("a method replaced over an earlier capture is wrapped again", async () => {
  const silence = silenced();
  try {
    await new JobOutput().capture("first", async () => {});
    const replaced = spyOn(console, "error").mockImplementation(() => {});
    try {
      const output = new JobOutput();
      await output.capture("second", async () => {
        console.error("kept");
      });
      expect(output.seal().lines.map(({ text }) => text)).toEqual(["kept"]);
      expect(replaced).toHaveBeenCalledTimes(1);
    } finally {
      replaced.mockRestore();
    }
  } finally {
    silence();
  }
});

test("output past its caps is cut and counted", async () => {
  const restore = silenced();
  try {
    const output = new JobOutput();
    await output.capture("noisy", async () => {
      console.log("x".repeat(JOB_OUTPUT_LIMITS.maxLineChars + 10));
      for (let line = 0; line < JOB_OUTPUT_LIMITS.maxLines + 4; line += 1) {
        console.log(`line ${line}`);
      }
    });
    const record = output.seal();
    expect(record.lines).toHaveLength(JOB_OUTPUT_LIMITS.maxLines);
    expect(record.lines[0]?.text).toEndWith("… [cut]");
    expect(record.omittedLines).toBe(5);
  } finally {
    restore();
  }
});

test("once a line is dropped for the byte cap, later lines are too, so the kept output has no gap", async () => {
  const restore = silenced();
  try {
    const output = new JobOutput();
    // Each long line is under the line cap; together they pass the byte cap.
    const long = "y".repeat(JOB_OUTPUT_LIMITS.maxLineChars);
    const fits = Math.floor(JOB_OUTPUT_LIMITS.maxBytes / long.length);
    await output.capture("noisy", async () => {
      for (let line = 0; line < fits + 1; line += 1) console.log(long);
      console.log("short");
    });
    const record = output.seal();
    expect(record.lines).toHaveLength(fits);
    expect(record.lines.some((line) => line.text === "short")).toBe(false);
    expect(record.omittedLines).toBe(2);
  } finally {
    restore();
  }
});

test("lines written after the output is sealed are dropped", async () => {
  const restore = silenced();
  try {
    const output = new JobOutput();
    let later: () => void = () => {};
    await output.capture("detached", async () => {
      later = () => console.log("too late");
    });
    const sealed = output.seal();
    await output.capture("detached", async () => later());
    expect(sealed.lines).toEqual([]);
    expect(output.seal().lines).toEqual([]);
  } finally {
    restore();
  }
});

test("a URL secret is redacted without its trailing slash, and its password alone", () => {
  const output = new JobOutput({
    redact: [
      " https://hc-ping.com/0d1f7f9e-uuid/ ",
      "postgres://maintenance:p%40ss-w0rd-long@db.internal:5432/app",
    ],
  });
  expect(output.redact("POST https://hc-ping.com/0d1f7f9e-uuid failed")).toBe(
    "POST [redacted] failed",
  );
  expect(
    output.redact(
      "auth failed for p@ss-w0rd-long and postgres://maintenance:p%40ss-w0rd-long@db.internal:5432/app",
    ),
  ).toBe("auth failed for [redacted] and [redacted]");
});

test("a console wrapper installed over the tee does not duplicate captured lines", async () => {
  const restore = silenced();
  const original = console.log;
  try {
    const first = new JobOutput({ now: () => new Date(0) });
    await first.capture(null, async () => {});
    // A library wraps the teed method and calls through, as Sentry does.
    const teed = console.log;
    console.log = (...args: unknown[]) => teed(...args);
    const second = new JobOutput({ now: () => new Date(0) });
    await second.capture("step", async () => {
      console.log("once");
    });
    expect(second.seal().lines.map((line) => line.text)).toEqual(["once"]);
  } finally {
    console.log = original;
    restore();
  }
});

test("a URL password with a malformed escape is redacted as written, without throwing", () => {
  const output = new JobOutput({
    redact: ["postgres://maintenance:bad%zz-password@db.internal/app"],
  });
  expect(output.redact("login bad%zz-password refused")).toBe(
    "login [redacted] refused",
  );
});

test("a secret inside a logged object is redacted in its JSON-escaped form", async () => {
  const restore = silenced();
  try {
    const secret = 'pa"ss\\word-long';
    const output = new JobOutput({ now: () => new Date(0), redact: [secret] });
    await output.capture(null, async () => {
      console.error({ connection: { password: secret } });
    });
    const [line] = output.seal().lines;
    expect(line?.text).toBe('{"connection":{"password":"[redacted]"}}');
  } finally {
    restore();
  }
});
