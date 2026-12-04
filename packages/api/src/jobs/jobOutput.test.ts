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
