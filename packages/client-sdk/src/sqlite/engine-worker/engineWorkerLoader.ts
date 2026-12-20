import { CoLocatedRustWorkerRequestTimeout } from "./coLocatedRustWorkerCommandRunner";
import {
  type CoLocatedRustDedicatedWorker,
  describeBrokenWorker,
  isCoLocatedRustWorkerStarted,
} from "./coLocatedRustWorkerProtocol";
import { EngineLostError } from "./engineLostError";

interface Candidate {
  readonly worker: CoLocatedRustDedicatedWorker;
  /** Takes the loader's listeners off the worker. */
  readonly release: () => void;
}

type LoaderState =
  | {
      readonly status: "loading";
      readonly candidates: readonly Candidate[];
      readonly timer: ReturnType<typeof setTimeout> | undefined;
    }
  | { readonly status: "done" };

/**
 * Waits until a worker's script runs. More than one worker may be asked for,
 * because a browser can lose a request without an error. The first one that
 * reports wins, and the others are ended before it gets its first message. So
 * never more than one of them can open the database: a worker opens it only when
 * it is told to.
 */
export class EngineWorkerLoader {
  private state: LoaderState = {
    candidates: [],
    status: "loading",
    timer: undefined,
  };
  private readonly outcome = Promise.withResolvers<void>();

  constructor(
    private readonly createWorker: () => CoLocatedRustDedicatedWorker,
    private readonly timeoutMs: number,
    private readonly onLoaded: (worker: CoLocatedRustDedicatedWorker) => void,
    private readonly onFailure: (reason: string) => void,
  ) {
    this.outcome.promise.catch(() => undefined);
  }

  /** Resolves once a worker is loaded, and rejects if none will be. */
  whenLoaded(): Promise<void> {
    return this.outcome.promise;
  }

  /**
   * Asks for a worker, beside one that may still come. From now on one of them
   * has the whole time to report.
   */
  request(): void {
    if (this.state.status === "done") return;
    clearTimeout(this.state.timer);
    const timer = setTimeout(
      () =>
        this.fail(
          new CoLocatedRustWorkerRequestTimeout("open", this.timeoutMs).message,
        ),
      this.timeoutMs,
    );
    this.state = { ...this.state, timer };
    try {
      this.add(this.createWorker());
    } catch (error: unknown) {
      this.failUnlessAnotherLoads(describeBrokenWorker(error));
    }
  }

  /** Ends every worker that has not reported yet. */
  cancel(reason: string): void {
    this.finish();
    this.outcome.reject(new EngineLostError(reason));
  }

  private add(worker: CoLocatedRustDedicatedWorker): void {
    if (this.state.status === "done") return;
    const onMessage = (event: MessageEvent<unknown>) => {
      if (this.state.status === "done") return;
      if (!isCoLocatedRustWorkerStarted(event.data)) return;
      this.finish(worker);
      this.onLoaded(worker);
      this.outcome.resolve();
    };
    const onError = (event: Event) => {
      if (this.state.status === "done") return;
      candidate.release();
      worker.terminate();
      const candidates = this.state.candidates.filter(
        (other) => other !== candidate,
      );
      this.state = { ...this.state, candidates };
      this.failUnlessAnotherLoads(describeBrokenWorker(event));
    };
    const candidate = {
      release: () => {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
      },
      worker,
    };
    const candidates = [...this.state.candidates, candidate];
    this.state = { ...this.state, candidates };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
  }

  private failUnlessAnotherLoads(reason: string): void {
    if (this.state.status === "loading" && this.state.candidates.length === 0) {
      this.fail(reason);
    }
  }

  private fail(reason: string): void {
    this.cancel(reason);
    this.onFailure(reason);
  }

  /** Lets go of every candidate and ends all but the `winner`. */
  private finish(winner?: CoLocatedRustDedicatedWorker): void {
    if (this.state.status === "done") return;
    const { candidates, timer } = this.state;
    this.state = { status: "done" };
    clearTimeout(timer);
    for (const { release, worker } of candidates) {
      release();
      if (worker !== winner) worker.terminate();
    }
  }
}
