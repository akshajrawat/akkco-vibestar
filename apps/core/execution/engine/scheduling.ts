import { AdeError, type ActivityBlocker } from "../../domain";
import type { Engine } from "../engine";
import { redact } from "../runtime/process";
import type { ExecutionState } from "./state";

/** Owns shared execution slots and maintenance leases; every writer observes the same state. */
export class EngineScheduling {
  private readonly waiting = new Map<string, { start: () => void; cancel: () => void }>();

  constructor(
    private readonly host: Pick<Engine, "changed" | "db">,
    private readonly state: ExecutionState,
  ) {}

  repositoryOperation = <T>(
    operation: () => Promise<T>,
    label = "Repository preparation is running",
  ) => {
    this.assertAvailable();

    const result = Promise.resolve()
      .then(operation)
      .finally(() => {
        this.state.repositoryOperations.delete(result);
        this.host.changed();
      });

    this.state.repositoryOperations.set(result, label);
    return result;
  };

  withStorageMaintenance = async <T>(operation: () => Promise<T>, drainingSignal?: AbortSignal) => {
    const blockers = this.cleanupBlockers(undefined, drainingSignal);
    if (blockers.length) {
      throw new AdeError("busy", "Storage cleanup is waiting for active operations to finish.", {
        blockers,
      });
    }

    this.state.maintenance = true;
    try {
      return await operation();
    } finally {
      this.state.maintenance = false;
      this.host.changed();
    }
  };

  cleanupBlockers = (idFilter?: string, drainingSignal?: AbortSignal): ActivityBlocker[] => {
    const blockers: ActivityBlocker[] = [];

    for (const [id, activity] of this.state.active) {
      if (activity.signal === drainingSignal) {
        continue;
      }

      blockers.push({
        id: `run:${id}`,
        kind: "viber",
        label: activity.purpose ? `${activity.purpose} is running` : `${id} is running`,
        stoppable: true,
      });
    }

    for (const id of this.waiting.keys()) {
      blockers.push({
        id: `run:${id}`,
        kind: "viber",
        label: "Viber message waiting to run",
        stoppable: true,
      });
    }

    for (const { blocker } of this.state.activities.values()) {
      blockers.push(blocker);
    }

    if (this.state.maintenance) {
      blockers.push({
        id: "storage-maintenance",
        kind: "maintenance",
        label: "Storage cleanup is already running",
        stoppable: false,
      });
    }

    if (!idFilter) {
      for (const [index, description] of [...this.state.repositoryOperations.values()].entries()) {
        blockers.push({
          id: `repository-operation:${index}`,
          kind: "repository",
          label: description,
          stoppable: false,
        });
      }
    }

    return blockers.filter(
      (b) =>
        !idFilter ||
        b.id === idFilter ||
        b.id === `run:${idFilter}` ||
        b.id === "storage-maintenance",
    );
  };

  trackActivity = (blocker: ActivityBlocker, stop: () => Promise<void>) => {
    this.assertAvailable();
    this.state.activities.set(blocker.id, { blocker, stop });
    this.host.changed();
    return () => {
      this.state.activities.delete(blocker.id);
      this.host.changed();
    };
  };

  stopActivity = async (id: string) => {
    if (id.startsWith("run:")) {
      const key = id.slice(4);
      const waiting = this.waiting.get(key);
      if (waiting) {
        waiting.cancel();
        return;
      }

      const active = this.state.active.get(key);
      if (active) {
        active.controller.abort();
        await active.promise;
      }
    } else {
      await this.state.activities.get(id)?.stop();
    }
  };

  assertAvailable = () => {
    if (this.state.maintenance || this.state.closed) {
      throw new AdeError(
        "busy",
        "Vibestar storage is being maintained. Try again when it finishes.",
      );
    }
  };

  private available = (key: string) =>
    !this.state.active.has(key) && this.state.active.size < this.host.db.settings().concurrency;

  assertExecutionSlot = (key: string) => {
    this.assertAvailable();
    if (!this.available(key)) {
      throw new AdeError("busy", "All execution slots are occupied.");
    }
  };

  queueExecution = async <T>(
    key: string,
    purpose: string,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ) => {
    this.assertAvailable();
    signal.throwIfAborted();
    if (this.waiting.has(key)) {
      throw new AdeError("busy", "This Viber already has a message waiting to run.");
    }

    this.startWaiting();
    if (this.available(key)) {
      return this.withExecutionSlot(key, purpose, signal, run);
    }

    return new Promise<T>((resolve, reject) => {
      const remove = () => {
        this.waiting.delete(key);
        signal.removeEventListener("abort", cancel);
      };

      const cancel = () => {
        remove();
        reject(new AdeError("cancelled", "The queued message was stopped."));
        this.host.changed();
      };

      this.waiting.set(key, {
        cancel,
        start: () => {
          remove();
          void this.withExecutionSlot(key, purpose, signal, run).then(resolve, reject);
        },
      });

      signal.addEventListener("abort", cancel, { once: true });
      this.host.changed();
    });
  };

  isQueued = (key: string) => this.waiting.has(key);

  startWaiting = () => {
    if (this.state.closed || this.state.maintenance || !this.waiting.size) {
      return;
    }

    let concurrency: number;
    try {
      ({ concurrency } = this.host.db.settings());
    } catch (error) {
      process.stderr.write(`Could not start queued Viber turns: ${redact(String(error))}\n`);
      return;
    }

    for (const [key, waiting] of this.waiting) {
      if (this.state.active.size >= concurrency) {
        break;
      }

      if (!this.state.active.has(key)) {
        waiting.start();
      }
    }
  };

  withExecutionSlot = async <T>(
    key: string,
    purpose: string,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ) => {
    this.assertExecutionSlot(key);
    const controller = new AbortController();
    const result = Promise.resolve().then(() => run(AbortSignal.any([signal, controller.signal])));

    const promise = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.state.active.delete(key);
        this.startWaiting();
        this.host.changed();
      });

    this.state.active.set(key, { controller, signal, promise, purpose });
    try {
      return await result;
    } finally {
      await promise;
    }
  };
}
