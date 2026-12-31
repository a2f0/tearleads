import { spawn } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";
import {
  buildLocalTailEnv,
  type CommandOutputVisibility,
  formatCommandFailure,
} from "./softResetCommandLog";
import { DescendantCleanupError, superviseCommand } from "./softResetProcess";
import type { InterruptPolicy } from "./softResetProcessState";

type Status = "running" | "succeeded" | "failed" | "interrupted";
interface Step {
  label: string;
  status: Status;
  elapsedMs: number;
}

// The deploy wrappers' minutes/seconds shape (scripts/lib/stepTimings.sh) plus
// milliseconds: 65204 prints as 1m05.204s. timings.json keeps raw ms.
function formatElapsed(ms: number) {
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  const millis = String(ms % 1000).padStart(3, "0");
  return `${Math.floor(ms / 60_000)}m${seconds}.${millis}s`;
}

// How a run that did not succeed leaves its lock: released after a normal
// failure during pre-cloud localStep() work, still held because that release
// failed, or preserved for manual recovery after any cloud step, interruption,
// terraform-state command, or automatic descendant cleanup.
type LockEnding = "released" | "release-failed" | "preserved";

function lockEnding(localFailure: boolean, released: boolean): LockEnding {
  if (!localFailure) return "preserved";
  return released ? "released" : "release-failed";
}

const RESET_STACKS = [
  "postgres",
  "storage",
  "edge",
  "website",
  "witness",
] as const;

export function refuseOverrides(run: Pick<ResetRun, "root" | "tier">) {
  for (const stack of RESET_STACKS) {
    const dir = join(run.root, "terraform/stacks", run.tier, stack);
    if (!lstatSync(dir).isDirectory()) {
      throw new Error(`Expected ${stack} Terraform stack directory.`);
    }
    if (
      readdirSync(dir).some((name) =>
        /(^override|_override)\.tf(\.json)?$/.test(name),
      )
    ) {
      throw new Error(
        `Foreign ${stack} override exists; identify its owner before recovery.`,
      );
    }
  }
}

// One sequential owner writes the append-only timing record. Cancellation is
// independent of progress; no resume/retry state or rollback is implied.
export class ResetRun {
  readonly dir: string;
  readonly privateDir: string;
  readonly env: NodeJS.ProcessEnv;
  private readonly lock: string;
  private readonly lockIdentity;
  private readonly started = performance.now();
  private readonly steps: Step[] = [];
  private readonly signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  private interrupted: NodeJS.Signals | undefined;
  private interruptChild: (() => void) | undefined;
  private cloudStepStarted = false;
  private descendantCleanupTriggered = false;
  private terraformPolicyUsed = false;
  private sequence = 0;
  private sha = "";
  private status: Status = "running";

  get isInterrupted() {
    return this.interrupted !== undefined;
  }

  get sourceSha() {
    return this.sha;
  }

  constructor(
    readonly root: string,
    readonly tier: "prod" | "staging",
    pinnedSha = "",
    private readonly priorTierCompleted = false,
  ) {
    this.sha = pinnedSha;
    process.umask(0o077);
    const base = join(homedir(), ".local/state/tearleads-soft-reset");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const info = lstatSync(base);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077
    ) {
      throw new Error(
        "Operational record directory must be an owned private directory.",
      );
    }
    this.lock = join(base, `${tier}.lock`);
    try {
      mkdirSync(this.lock, { mode: 0o700 });
    } catch {
      throw new Error(
        `Reset lock exists: ${this.lock}. Investigate the owning run; never blindly rerun.`,
      );
    }
    this.lockIdentity = lstatSync(this.lock);
    this.dir = mkdtempSync(join(base, "run-"));
    this.privateDir = join(this.dir, "private");
    mkdirSync(this.privateDir, { mode: 0o700 });
    writeFileSync(
      join(this.lock, "owner.json"),
      JSON.stringify({ pid: process.pid, root, tier, run: this.dir }),
      { mode: 0o600 },
    );
    // Eliminate development connection fallbacks and Terraform argument injection.
    this.env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(GIT_|TF_CLI_ARGS|TF_WORKSPACE$|TF_DATA_DIR$|DATABASE_URL$|POSTGRES_URL$|PG|AWS_(PROFILE|DEFAULT_PROFILE|SESSION_TOKEN|SECURITY_TOKEN)$|TEARLEADS_TEARDOWN_TIER$|BASH_ENV$|ENV$|SHELLOPTS$)/.test(
            key,
          ),
      ),
    );
    Object.assign(this.env, {
      TMPDIR: this.privateDir,
      TF_IN_AUTOMATION: "1",
    });
    for (const signal of this.signals) process.on(signal, this.interrupt);
    this.persist();
    console.log(`Private run record: ${this.dir}`);
  }

  private interrupt = (signal: NodeJS.Signals) => {
    this.interrupted ??= signal;
    this.interruptChild?.();
  };

  async exec(
    args: string[],
    interruptPolicy: InterruptPolicy,
    extraEnv: NodeJS.ProcessEnv = {},
    cwd = this.root,
    visibility: CommandOutputVisibility = "private",
  ): Promise<string> {
    if (this.interrupted)
      throw new Error("Interrupted; manual recovery required.");
    if (
      visibility === "local-build-tail" &&
      (this.cloudStepStarted ||
        interruptPolicy !== "bounded-command" ||
        Object.keys(extraEnv).length > 0)
    ) {
      throw new Error(
        "Terminal failure tails are permitted only for secret-free local bounded commands.",
      );
    }
    if (interruptPolicy === "terraform-state") this.terraformPolicyUsed = true;
    const sequence = ++this.sequence;
    const prefix = join(this.privateDir, `command-${sequence}`);
    writeFileSync(
      `${prefix}.json`,
      JSON.stringify({ args, cwd, interruptPolicy }),
      {
        mode: 0o600,
      },
    );
    const out = openSync(`${prefix}.out`, "wx", 0o600);
    const err = openSync(`${prefix}.err`, "wx", 0o600);
    let code: number | null;
    const childEnv =
      visibility === "local-build-tail"
        ? buildLocalTailEnv(this.env)
        : { ...this.env, ...extraEnv };
    try {
      const child = spawn(args[0] ?? "", args.slice(1), {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ["ignore", out, err],
      });
      const command = superviseCommand(child, interruptPolicy);
      this.interruptChild = command.interrupt;
      if (this.interrupted) command.interrupt();
      try {
        code = await command.completed;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } catch (error) {
        if (error instanceof DescendantCleanupError)
          this.descendantCleanupTriggered = true;
        throw error;
      } finally {
        this.interruptChild = undefined;
      }
    } finally {
      closeSync(out);
      closeSync(err);
    }
    if (this.interrupted)
      throw new Error("Interrupted; manual recovery required.");
    if (code !== 0)
      throw new Error(
        formatCommandFailure({ args, code, sequence, prefix, visibility }),
      );
    return readFileSync(`${prefix}.out`, "utf8").trim();
  }

  async source() {
    this.requireLock();
    const sha = await this.exec(
      ["git", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"],
      "bounded-command",
    );
    const dirty = await this.exec(
      [
        "git",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain",
        "--untracked-files=all",
      ],
      "bounded-command",
    );
    const root = await this.exec(
      ["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
      "bounded-command",
    );
    if (
      !/^[a-f0-9]{40}$/.test(sha) ||
      dirty ||
      root !== this.root ||
      (this.sha && this.sha !== sha)
    ) {
      throw new Error(
        "Source must remain clean at the pinned commit throughout the reset.",
      );
    }
    this.sha = sha;
    refuseOverrides(this);
  }

  async localStep<T>(label: string, effect: () => Promise<T>): Promise<T> {
    return this.runStep(label, effect);
  }

  async step<T>(label: string, effect: () => Promise<T>): Promise<T> {
    this.cloudStepStarted = true;
    return this.runStep(label, effect);
  }

  private async runStep<T>(
    label: string,
    effect: () => Promise<T>,
  ): Promise<T> {
    const step: Step = { label, status: "running", elapsedMs: 0 };
    const start = performance.now();
    this.steps.push(step);
    this.persist();
    console.log(`--- ${label} ---`);
    try {
      await this.source();
      const result = await effect();
      await this.source();
      step.status = "succeeded";
      return result;
    } catch (error) {
      step.status = this.interrupted ? "interrupted" : "failed";
      throw error;
    } finally {
      step.elapsedMs = Math.round(performance.now() - start);
      this.persist();
      console.log(
        `${label}: ${step.status} (${formatElapsed(step.elapsedMs)})`,
      );
    }
  }

  private persist() {
    writeFileSync(
      join(this.dir, "timings.next.json"),
      JSON.stringify(
        {
          status: this.status,
          tier: this.tier,
          source: this.sha,
          pid: process.pid,
          steps: this.steps,
          elapsedMs: Math.round(performance.now() - this.started),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(
      join(this.dir, "timings.next.json"),
      join(this.dir, "timings.json"),
    );
  }

  private requireLock() {
    const lock = lstatSync(this.lock, { throwIfNoEntry: false });
    if (
      lock?.ino !== this.lockIdentity.ino ||
      lock?.dev !== this.lockIdentity.dev
    ) {
      throw new Error(
        "Active reset lock ownership changed; stop and investigate.",
      );
    }
  }

  private failedBeforeCloud() {
    if (
      this.cloudStepStarted ||
      this.descendantCleanupTriggered ||
      this.terraformPolicyUsed
    )
      return false;
    const last = this.steps.at(-1);
    return (
      last?.status === "failed" &&
      this.steps.slice(0, -1).every((step) => step.status === "succeeded")
    );
  }

  // Removes each path while this run still owns the lock, as one timed step.
  private release(label: string, paths: readonly string[]) {
    const started = performance.now();
    const step: Step = { label, status: "running", elapsedMs: 0 };
    this.steps.push(step);
    try {
      for (const path of paths) {
        this.requireLock();
        rmSync(path, { recursive: true });
      }
      step.status = "succeeded";
      return true;
    } catch {
      step.status = "failed";
      console.error(
        `${label === "cleanup" ? "Cleanup" : "Releasing the lock"} failed; inspect the remaining private record and lock ownership.`,
      );
      return false;
    } finally {
      step.elapsedMs = Math.round(performance.now() - started);
    }
  }

  // What the operator does next, by how the stopped run left its lock.
  private recoveryAdvice(ending: LockEnding, stoppedAt: string) {
    const record = `${this.dir}/timings.json`;
    switch (ending) {
      case "released": {
        const nextAction = this.priorTierCompleted
          ? `rerun ${this.tier} only (an earlier tier already completed)`
          : "rerun the command";
        return `Stopped at ${stoppedAt}, before any cloud call, so no ${this.tier} cloud resource changed. Released lock: ${this.lock}\nRead ${record} and the private command logs beside it, fix the reported issue, then ${nextAction}.`;
      }
      case "release-failed":
        return `Stopped at ${stoppedAt}, before any cloud call, so no ${this.tier} cloud resource changed, but the lock could not be released: ${this.lock}\nIdentify its owner from ${record} and docs/developer/operations/greenfield-reset.md before removing it.`;
      case "preserved":
        return `Stopped at ${stoppedAt}. Maintenance or a partial rebuild may remain. No rollback occurred.\nPreserved lock: ${this.lock}\nRead ${record} and docs/developer/operations/greenfield-reset.md before manual recovery; do not rerun the reset.`;
    }
  }

  async finish(success: boolean) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (success && !this.interrupted)
      success = this.release("cleanup", [this.privateDir, this.lock]);
    const stoppedAt = this.steps.at(-1)?.label ?? "startup";
    // Keep the private logs: they hold the reason the pre-cloud step failed.
    const local = !success && !this.interrupted && this.failedBeforeCloud();
    const released = local && this.release("release-lock", [this.lock]);
    this.status = this.interrupted
      ? "interrupted"
      : success
        ? "succeeded"
        : "failed";
    this.persist();
    for (const signal of this.signals) process.off(signal, this.interrupt);
    console.log(`--- Timing summary: ${this.status} ---`);
    for (const step of this.steps)
      console.log(
        `${step.label}\t${step.status}\t${formatElapsed(step.elapsedMs)}`,
      );
    const total = Math.round(performance.now() - this.started);
    console.log(`total\t${this.status}\t${formatElapsed(total)}`);
    if (this.status !== "succeeded")
      console.error(
        this.recoveryAdvice(lockEnding(local, released), stoppedAt),
      );
    return this.status === "succeeded"
      ? 0
      : this.interrupted
        ? 128 + constants.signals[this.interrupted]
        : 1;
  }
}
