import { setMaxListeners } from "node:events";
import type { Settings } from "./types.ts";

/** One ledger and cancellation domain across all projects and both phases (agent execution time is not observation time). */
export class CaptureBudget {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly settings: Settings;
  private bytes = 0;
  private readonly paths = new Set<string>();
  private timeLeft: number;
  private deadline = Infinity;

  constructor(settings: Settings) {
    this.settings = settings;
    this.timeLeft = settings.turnTimeoutMs;
    setMaxListeners(0, this.signal); // bounded worker pool + cancellable queue
  }

  check = (): void => {
    if (performance.now() >= this.deadline && !this.signal.aborted) this.timeout();
    this.signal.throwIfAborted();
  };

  path(project: string, rel: string): void {
    this.check();
    this.paths.add(`${project}\0${rel}`);
    if (this.paths.size > this.settings.maxPathsPerTurn) throw new Error(`maxPathsPerTurn exceeded (${this.settings.maxPathsPerTurn}): ${rel}`);
  }

  reserve(bytes: number, label: string, file = true): void {
    this.check();
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`Invalid size for ${label}`);
    if (file && bytes > this.settings.maxFileBytes) throw new Error(`maxFileBytes exceeded (${this.settings.maxFileBytes}): ${label} (${bytes} bytes)`);
    if (bytes > this.settings.maxTurnBytes - this.bytes) throw new Error(`maxTurnBytes exceeded (${this.settings.maxTurnBytes}): ${label}`);
    this.bytes += bytes;
  }

  private timeout(): void { this.controller.abort(new Error(`turnTimeoutMs exceeded (${this.settings.turnTimeoutMs} ms of observation)`)); }

  async phase<T>(fn: () => Promise<T>): Promise<T> {
    this.check();
    const start = performance.now();
    this.deadline = start + this.timeLeft;
    const timer = setTimeout(() => this.timeout(), Math.ceil(this.timeLeft));
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(this.signal.reason);
      this.signal.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([cancelled, fn()]);
      this.check();
      return result;
    } catch (error) {
      this.controller.abort(error); // halt sibling workers, queued and running Git commands
      throw error;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", abort);
      this.timeLeft -= performance.now() - start;
      this.deadline = Infinity;
    }
  }
}
