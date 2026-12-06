import { expect, it, vi } from "vitest";
import {
  EngineScheduling,
  type ExecutionResource,
} from "../../../apps/core/execution/engine/scheduling";
import { ExecutionState } from "../../../apps/core/execution/engine/state";

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;

  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, reject, resolve };
};

const setup = (concurrency = 2) => {
  const state = new ExecutionState();
  const changed = vi.fn();

  const scheduling = new EngineScheduling(
    {
      changed,
      db: { settings: () => ({ concurrency }) },
      delegations: { dispatch: vi.fn() },
    } as never,
    state,
  );

  return { changed, scheduling };
};

it("skips a resource-blocked queued turn and admits it on release", async () => {
  const { scheduling } = setup(2);
  let ready = false;

  const resource: ExecutionResource = {
    id: "shared-computer",
    ready: () => ready,
  };

  const started: string[] = [];
  const normal = deferred();
  const computer = deferred();
  const next = deferred();
  const signal = new AbortController().signal;

  const normalTurn = scheduling.queueExecution("normal", "Normal turn", signal, async () => {
    started.push("normal");
    await normal.promise;
  });

  const computerTurn = scheduling.queueExecution(
    "computer",
    "Computer turn",
    signal,
    async () => {
      started.push("computer");
      await computer.promise;
    },
    resource,
  );

  expect(scheduling.isQueued("computer")).toBe(true);

  const nextTurn = scheduling.queueExecution("next", "Next turn", signal, async () => {
    started.push("next");
    await next.promise;
  });

  await Promise.resolve();
  expect(started).toEqual(["normal", "next"]);
  expect(scheduling.isQueued("computer")).toBe(true);

  ready = true;
  scheduling.startWaiting();
  expect(started).toEqual(["normal", "next"]);

  normal.resolve();
  await normalTurn;
  await vi.waitFor(() => expect(started).toContain("computer"));

  computer.resolve();
  next.resolve();
  await Promise.all([computerTurn, nextTurn]);
});

it("reserves a resource at admission before the turn starts", async () => {
  const { scheduling } = setup(2);
  let reserved = 0;

  const resource: ExecutionResource = {
    id: "shared-computer",
    ready: () => true,
    reserve: () => {
      reserved++;
      return () => {
        reserved--;
      };
    },
  };

  const started: string[] = [];
  const first = deferred();

  const firstTurn = scheduling.queueExecution(
    "first",
    "First turn",
    new AbortController().signal,
    async () => {
      started.push("first");
      await first.promise;
    },
    resource,
  );

  const secondTurn = scheduling.queueExecution(
    "second",
    "Second turn",
    new AbortController().signal,
    async () => {
      started.push("second");
    },
    resource,
  );

  await Promise.resolve();
  expect(reserved).toBe(1);
  expect(started).toEqual(["first"]);
  expect(scheduling.isQueued("second")).toBe(true);

  first.resolve();
  await firstTurn;
  await vi.waitFor(() => expect(started).toContain("second"));
  await secondTurn;
  expect(reserved).toBe(0);
});

it("cancels a queued resource-blocked turn without starting it", async () => {
  const { scheduling } = setup(2);
  const started: string[] = [];
  const holder = deferred();

  const resource: ExecutionResource = {
    id: "shared-computer",
    ready: () => false,
  };

  const active = scheduling.queueExecution(
    "active",
    "Active turn",
    new AbortController().signal,
    async () => {
      started.push("active");
      await holder.promise;
    },
  );

  const controller = new AbortController();

  const queued = scheduling.queueExecution(
    "computer",
    "Computer turn",
    controller.signal,
    async () => {
      started.push("computer");
    },
    resource,
  );

  expect(scheduling.isQueued("computer")).toBe(true);
  controller.abort();

  await expect(queued).rejects.toThrow("stopped");
  expect(scheduling.isQueued("computer")).toBe(false);
  expect(started).toEqual(["active"]);

  holder.resolve();
  await active;
});

it("settles a failed readiness gate without stopping later queued turns", async () => {
  const { scheduling } = setup(2);
  const started: string[] = [];
  const first = deferred();
  const second = deferred();
  let gate: "blocked" | "throw" = "blocked";

  const resource: ExecutionResource = {
    id: "shared-computer",
    ready: () => {
      if (gate === "throw") {
        throw new Error("Settings unavailable");
      }

      return false;
    },
  };

  const active = scheduling.queueExecution(
    "active",
    "Active turn",
    new AbortController().signal,
    async () => {
      started.push("active");
      await first.promise;
    },
  );

  const other = scheduling.queueExecution(
    "other",
    "Other turn",
    new AbortController().signal,
    async () => {
      started.push("other");
      await second.promise;
    },
  );

  const computer = scheduling.queueExecution(
    "computer",
    "Computer turn",
    new AbortController().signal,
    async () => {
      started.push("computer");
    },
    resource,
  );

  const queued = scheduling.queueExecution(
    "queued",
    "Queued turn",
    new AbortController().signal,
    async () => {
      started.push("queued");
    },
  );

  expect(scheduling.isQueued("computer")).toBe(true);
  expect(scheduling.isQueued("queued")).toBe(true);

  gate = "throw";
  first.resolve();
  await active;
  await expect(computer).rejects.toThrow("Settings unavailable");
  await vi.waitFor(() => expect(started).toContain("queued"));
  await queued;
  second.resolve();
  await other;
});
