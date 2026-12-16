// @ts-nocheck
import { test, expect, afterEach } from "bun:test";
import { linux } from "./kernel-host.ts";
import { makeSharedQueues } from "./virtio/shared-queues.ts";

const origWorker = globalThis.Worker;

afterEach(() => {
  globalThis.Worker = origWorker;
});

function installMockWorker() {
  const workers = [];
  class MockWorker {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.onmessage = null;
      this.onmessageerror = null;
      this.onerror = null;
      this.posted = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage(msg) {
      this.posted.push(msg);
    }
    terminate() {
      this.terminated = true;
    }
    emit(data) {
      this.onmessage?.({ data });
    }
  }
  globalThis.Worker = MockWorker;
  return workers;
}

async function bootMockHost() {
  const workers = installMockWorker();
  await linux({
    worker_url: "mock://kernel-worker.ts",
    variant: "wasm32_default",
    vmlinux: {},
    boot_cmdline: "",
    initrd: null,
    log: () => {},
    virtio_queues: makeSharedQueues(),
  });
  const cpu0 = workers[0];
  cpu0.emit({ method: "start_primary", init_task: 100 });
  return { workers, cpu0 };
}

test("create_and_run_task marks prev_task non-running so subsequent release_task terminates its Worker", async () => {
  const { workers, cpu0 } = await bootMockHost();

  // init_task (100) spawns task 200 (bash subshell) via create_and_run_task.
  cpu0.emit({
    method: "create_and_run_task",
    prev_task: 100,
    new_task: 200,
    name: "bash",
    user_executable: null,
  });
  const task200 = workers[1];
  expect(task200.terminated).toBe(false);

  // Task 200 exits and switches directly to newly created task 201 via create_and_run_task.
  // Before the fix, task 200 stayed running=true so release_task(200) stranded its Worker forever.
  task200.emit({
    method: "create_and_run_task",
    prev_task: 200,
    new_task: 201,
    name: "child",
    user_executable: null,
  });
  const task201 = workers[2];
  expect(task200.terminated).toBe(false);

  // Parent / finish_task_switch releases dead task 200 -> its Worker must terminate immediately.
  task201.emit({ method: "release_task", dead_task: 200 });
  expect(task200.terminated).toBe(true);
});

test("create_and_run_task reaps prev_task immediately when release_task arrived while running", async () => {
  const { workers, cpu0 } = await bootMockHost();

  cpu0.emit({
    method: "create_and_run_task",
    prev_task: 100,
    new_task: 300,
    name: "dying",
    user_executable: null,
  });
  const task300 = workers[1];

  // release_task arrives while task 300 is still running -> deferred via kill=true.
  task300.emit({ method: "release_task", dead_task: 300 });
  expect(task300.terminated).toBe(false);

  // Task 300 switches out to brand-new task 301 via create_and_run_task -> must reap 300 now.
  task300.emit({
    method: "create_and_run_task",
    prev_task: 300,
    new_task: 301,
    name: "next",
    user_executable: null,
  });
  expect(task300.terminated).toBe(true);
});

test("exec_module_cache uses LRU eviction so hot binaries survive one-shot configure probe churn", async () => {
  const { workers, cpu0 } = await bootMockHost();
  const mod = (id) => ({ id });

  // Seed hot toolchain binary first (oldest by insertion time).
  cpu0.emit({
    method: "exec_module_add",
    hash: "hot-clang",
    module: mod("clang"),
    table_initial: 1,
  });
  cpu0.emit({ method: "exec_module_add", hash: "cold-0", module: mod("cold-0"), table_initial: 1 });

  // Add 63 more one-shot probe binaries, refreshing hot-clang midway so it stays MRU.
  for (let i = 1; i <= 63; i++) {
    if (i === 32) {
      cpu0.emit({ method: "exec_module_hit", hash: "hot-clang" });
    }
    cpu0.emit({
      method: "exec_module_add",
      hash: `probe-${i}`,
      module: mod(`probe-${i}`),
      table_initial: 1,
    });
  }

  // Spawn a new task and inspect the exec_modules snapshot delivered to it.
  cpu0.emit({
    method: "create_and_run_task",
    prev_task: 100,
    new_task: 400,
    name: "worker",
    user_executable: null,
  });
  const snapshot = new Map(workers[1].posted[0].exec_modules);
  expect(snapshot.size).toBe(64);
  expect(snapshot.has("hot-clang")).toBe(true);
  expect(snapshot.has("cold-0")).toBe(false);
});
