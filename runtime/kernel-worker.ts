// oxlint-disable -- vendored upstream linux-wasm host runtime (adapted from linux.js/linux-worker.js); exempt from our lint rules, like pc's vendor/ tree
// SPDX-License-Identifier: GPL-2.0-only
//
// Adapted from linux-wasm's runtime/linux-worker.js (Joel Severin, GPL-2.0) —
// the per-task Web Worker that runs vmlinux/user wasm over the shared memory.
// pc additions (ticket #74) are marked "pc:". The 9P filesystem rides the stock
// virtio-9p transport (issue #10), serviced by the main-thread host devices —
// this worker only forwards the vq kick. See vendor/linux-wasm/SOURCE.md.
import { DynamicLoader } from "./dylink.ts";
import type { EnvImports } from "./dylink.ts";
import {
  makeCaptureStack,
  isPendingUnwind,
  stopUnwind,
  assertUnwindWithinBounds,
  startRewind,
} from "./asyncify.ts";
import type { CaptureStack } from "./asyncify.ts";
import { instrument as softmmuInstrument, isInstrumented } from "./softmmu-pass.ts";
import { UserFault, readUser, readUserCString, writeUser } from "./mmu-uaccess.ts";
import { FfiTrampolines, isFunctionExport } from "./ffi-codegen.ts";
import type { WasmFunction, WasmValType } from "./ffi-codegen.ts";
import { WlDevice } from "./virtio/wl-device.ts";
import type { WaylandBridge } from "./virtio/wl-device.ts";
import { NetDevice } from "./virtio/net-device.ts";
import { BlkDevice } from "./virtio/blk-device.ts";
import { NinePVirtioDevice } from "./virtio/ninep-device.ts";
import { ConsoleVirtioDevice, CONSOLE_BASE, CONSOLE_DEVICES } from "./virtio/console-device.ts";
import { VsockVirtioDevice } from "./virtio/vsock-device.ts";
import { SndVirtioDevice } from "./virtio/snd-device.ts";
import { SharedQueues, virtioWasmIrq } from "./virtio/shared-queues.ts";
import type {
  ExecModuleEntry,
  InitMessage,
  LockName,
  TaskLocks,
  UserExecutable,
  WorkerMessage,
} from "./kernel-host.ts";
import type { WorkerScope } from "./worker-port.ts";
import { VirtioWasmDevice } from "./virtio/device.ts";
import type { VirtioWasmDeviceOptions } from "./virtio/device.ts";

// This module runs as a dedicated Web Worker (the Node harness shims `self` as a
// plain object with the same postMessage/onmessage shape).
declare const self: WorkerScope;

/// An error-like value's stack, else its message (what a thrown value or a
/// rejection reason says about itself), or undefined.
function stackOrMessage(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const v = value as { stack?: unknown; message?: unknown };
  return v.stack || v.message;
}

/// Wall-clock milliseconds at the epoch of performance.now(). Every engine
/// host has performance.timeOrigin except some ahead-of-time hosts; there,
/// the same anchor is computed once at load.
const TIME_ORIGIN: number =
  (performance as { timeOrigin?: number }).timeOrigin ?? Date.now() - performance.now();

/// Node's process global, read only to detect the Node harness (absent in a
/// browser worker).
declare const process: { env?: Record<string, string | undefined> } | undefined;

/// A function or class a captured stack trace starts below (V8 omits its frame
/// and every frame above it).
type StackTraceBoundary =
  | ((...args: never[]) => unknown)
  | (abstract new (...args: never[]) => unknown);

/// V8's ErrorConstructor extension (not in the standard lib; absent elsewhere).
interface V8ErrorConstructor {
  readonly prototype: Error;
  captureStackTrace?(target: object, constructorOpt?: StackTraceBoundary): void;
}

/// A wasm integer of the kernel's word size: number on wasm32, bigint on wasm64.
type UlongValue = number | bigint;

/// A mutable/immutable wasm global holding a kernel word (i32 or i64).
type UlongGlobal = WebAssembly.Global<"i32" | "i64">;

/// The shared kernel memory. On a wasm64 variant it is a memory64 (address
/// "i64"), whose grow() takes and returns a bigint — lib.dom's
/// WebAssembly.AddressValue is still number-only, so the bigint form is added.
type KernelMemory = WebAssembly.Memory & { grow(delta: bigint): bigint };

/// The parent's dynamic-linking state carried into a cloned child worker.
type DynSnapshot = ReturnType<DynamicLoader["snapshot"]>;

/// The params wasm_load_executable records for user_executable_setup().
interface UserExecutableParams {
  data_start: number;
  table_start: number;
  pt_base: number;
  table_initial: number;
}

/// A user syscall entry: (sp, tp, nr, arg0..argN), wasm integers in and out.
type SyscallFn = (...args: UlongValue[]) => UlongValue;

/// The vmlinux exports this worker calls: the kernel's side of the ABI, read
/// from the instance by bindVmlinuxExports().
type VmlinuxExports = {
  init_task: UlongGlobal;
  boot_command_line: UlongGlobal;
  initrd_start: UlongGlobal;
  initrd_end: UlongGlobal;
  _start: () => void;
  _start_secondary: (idle_task: UlongValue) => void;
  /// 1 for a task created without a kernel-thread fn (a clone child), else 0.
  ret_from_fork: (prev_task: UlongValue, new_task: UlongValue) => number;
  raise_interrupt: (cpu: number, irq: number) => void;
  raise_exception: () => void;
  get_user_stack_pointer: () => UlongValue;
  get_user_tls_base: () => UlongValue;
  wasm_raised_irqs_ptr?: (cpu: number) => UlongValue;
  wasm_collapse?: () => void;
  /// Only MMU kernels export it (patch 0026).
  wasm_fork_current?: (sp: UlongValue, tls: UlongValue, ctl: UlongValue) => UlongValue;
  wasm_syscall_0: SyscallFn;
  wasm_syscall_1: SyscallFn;
  wasm_syscall_2: SyscallFn;
  wasm_syscall_3: SyscallFn;
  wasm_syscall_4: SyscallFn;
  wasm_syscall_5: SyscallFn;
  wasm_syscall_6: SyscallFn;
};
/// The user-executable exports this worker calls (all optional: which ones a
/// binary has depends on how it was linked and instrumented). The asyncify
/// controls are read from the instance itself (asyncify.ts).
type UserExports = {
  _start?: () => void;
  __libc_clone_callback?: () => void;
  __libc_handle_signal?: () => void;
  __set_tls_base?: (tls: UlongValue) => void;
  __get_tls_base?: () => UlongValue;
  __mmu_pt_base?: UlongGlobal;
  __mmu_start?: () => void;
  __wasm_apply_data_relocs?: () => void;
  __wasm_early_tp_init?: () => void;
  __wasm_call_ctors?: () => void;
};

/// A user executable's instance with its exports bound.
interface UserProgram {
  instance: WebAssembly.Instance;
  exports: UserExports;
}

/// A function the module exports, or undefined when it has none.
function exportedFunction(exports: WebAssembly.Exports, name: string): WasmFunction | undefined {
  const value = exports[name];
  if (value === undefined) return undefined;
  if (!isFunctionExport(value)) throw new Error(`wasm export ${name} is not a function`);
  return value;
}

/// A kernel-word global the module exports, or undefined when it has none.
function exportedGlobal(exports: WebAssembly.Exports, name: string): UlongGlobal | undefined {
  const value = exports[name];
  if (value === undefined) return undefined;
  if (!(value instanceof WebAssembly.Global))
    throw new Error(`wasm export ${name} is not a global`);
  return value as UlongGlobal;
}

/// An export the ABI cannot run without.
function requiredExport<T>(value: T | undefined, module: string, name: string): T {
  if (value === undefined) throw new Error(`${module} does not export ${name}`);
  return value;
}

/// Read the vmlinux exports this worker calls, checking each one's kind.
function bindVmlinuxExports(exports: WebAssembly.Exports): VmlinuxExports {
  const global = (name: string) => requiredExport(exportedGlobal(exports, name), "vmlinux", name);
  const fn = (name: string) => requiredExport(exportedFunction(exports, name), "vmlinux", name);
  return {
    init_task: global("init_task"),
    boot_command_line: global("boot_command_line"),
    initrd_start: global("initrd_start"),
    initrd_end: global("initrd_end"),
    _start: fn("_start") as VmlinuxExports["_start"],
    _start_secondary: fn("_start_secondary") as VmlinuxExports["_start_secondary"],
    ret_from_fork: fn("ret_from_fork") as VmlinuxExports["ret_from_fork"],
    raise_interrupt: fn("raise_interrupt") as VmlinuxExports["raise_interrupt"],
    raise_exception: fn("raise_exception") as VmlinuxExports["raise_exception"],
    get_user_stack_pointer: fn(
      "get_user_stack_pointer",
    ) as VmlinuxExports["get_user_stack_pointer"],
    get_user_tls_base: fn("get_user_tls_base") as VmlinuxExports["get_user_tls_base"],
    wasm_raised_irqs_ptr: exportedFunction(
      exports,
      "wasm_raised_irqs_ptr",
    ) as VmlinuxExports["wasm_raised_irqs_ptr"],
    wasm_collapse: exportedFunction(exports, "wasm_collapse") as VmlinuxExports["wasm_collapse"],
    wasm_fork_current: exportedFunction(
      exports,
      "wasm_fork_current",
    ) as VmlinuxExports["wasm_fork_current"],
    wasm_syscall_0: fn("wasm_syscall_0") as VmlinuxExports["wasm_syscall_0"],
    wasm_syscall_1: fn("wasm_syscall_1") as VmlinuxExports["wasm_syscall_1"],
    wasm_syscall_2: fn("wasm_syscall_2") as VmlinuxExports["wasm_syscall_2"],
    wasm_syscall_3: fn("wasm_syscall_3") as VmlinuxExports["wasm_syscall_3"],
    wasm_syscall_4: fn("wasm_syscall_4") as VmlinuxExports["wasm_syscall_4"],
    wasm_syscall_5: fn("wasm_syscall_5") as VmlinuxExports["wasm_syscall_5"],
    wasm_syscall_6: fn("wasm_syscall_6") as VmlinuxExports["wasm_syscall_6"],
  };
}

/// Read the user-executable exports this worker calls, checking each one's kind.
function bindUserExports(exports: WebAssembly.Exports): UserExports {
  return {
    _start: exportedFunction(exports, "_start") as UserExports["_start"],
    __libc_clone_callback: exportedFunction(
      exports,
      "__libc_clone_callback",
    ) as UserExports["__libc_clone_callback"],
    __libc_handle_signal: exportedFunction(
      exports,
      "__libc_handle_signal",
    ) as UserExports["__libc_handle_signal"],
    __set_tls_base: exportedFunction(exports, "__set_tls_base") as UserExports["__set_tls_base"],
    __get_tls_base: exportedFunction(exports, "__get_tls_base") as UserExports["__get_tls_base"],
    __mmu_pt_base: exportedGlobal(exports, "__mmu_pt_base"),
    __mmu_start: exportedFunction(exports, "__mmu_start") as UserExports["__mmu_start"],
    __wasm_apply_data_relocs: exportedFunction(
      exports,
      "__wasm_apply_data_relocs",
    ) as UserExports["__wasm_apply_data_relocs"],
    __wasm_early_tp_init: exportedFunction(
      exports,
      "__wasm_early_tp_init",
    ) as UserExports["__wasm_early_tp_init"],
    __wasm_call_ctors: exportedFunction(
      exports,
      "__wasm_call_ctors",
    ) as UserExports["__wasm_call_ctors"],
  };
}

/// The host imports vmlinux calls, in their wasm32 form: every argument is an
/// i32 (a number). The two i64 results are bigints. On wasm64 vmlinux passes
/// and takes kernel words as i64; wasm64HostCallbacks() adapts these.
interface HostCallbacks {
  wasm_start_cpu(cpu: number, idle_task: number): void;
  wasm_stop_cpu(cpu: number): void;
  wasm_create_and_run_task(
    prev_task: number,
    new_task: number,
    name: number,
    bin_start: number,
    bin_end: number,
    data_start: number,
    table_start: number,
    pt_base: number,
    fork_ctl: number,
  ): number;
  wasm_release_task(dead_task: number): void;
  wasm_serialize_tasks(prev_task: number, next_task: number): number;
  wasm_panic(msg: number): never;
  wasm_dump_stacktrace(stack_trace: number, max_size: number): void;
  __mmu_set_pt_base(pt_base: number): void;
  wasm_load_executable(
    bin_start: number,
    bin_end: number,
    data_start: number,
    table_start: number,
    pt_base: number,
  ): number;
  wasm_user_mode_tail(flow: number): void;
  wasm_cpu_clock_get_monotonic(): bigint;
  wasm_random_get_bytes(buffer: number, count: number): number;
  /// The ring addresses are i64 in both builds.
  wasm_virtio_setup_queue(
    dev: number,
    q: number,
    desc: bigint,
    avail: bigint,
    used: bigint,
    num: number,
  ): void;
  wasm_virtio_notify(dev: number, q: number): void;
  wasm_virtio_get_features(dev: number): bigint;
  /// The buffer address is i64 in both builds.
  wasm_virtio_config_read(dev: number, off: number, buf: bigint, len: number): void;
  wasm_virtio_config_write(dev: number, off: number, buf: bigint, len: number): void;
  wasm_virtio_reset(dev: number): void;
}

/// The host imports as a wasm64 vmlinux calls them: kernel words arrive as
/// i64 (bigint) and every result goes back as an i64. Each argument is
/// truncated to a number, which holds for memories under 4G.
const wasm64HostCallbacks = (c: HostCallbacks) => {
  const n = Number;
  return {
    wasm_start_cpu: (cpu: UlongValue, idle_task: UlongValue) =>
      c.wasm_start_cpu(n(cpu), n(idle_task)),
    wasm_stop_cpu: (cpu: UlongValue) => c.wasm_stop_cpu(n(cpu)),
    wasm_create_and_run_task: (
      prev_task: UlongValue,
      new_task: UlongValue,
      name: UlongValue,
      bin_start: UlongValue,
      bin_end: UlongValue,
      data_start: UlongValue,
      table_start: UlongValue,
      pt_base: UlongValue,
      fork_ctl: UlongValue,
    ) =>
      BigInt(
        c.wasm_create_and_run_task(
          n(prev_task),
          n(new_task),
          n(name),
          n(bin_start),
          n(bin_end),
          n(data_start),
          n(table_start),
          n(pt_base),
          n(fork_ctl),
        ),
      ),
    wasm_release_task: (dead_task: UlongValue) => c.wasm_release_task(n(dead_task)),
    wasm_serialize_tasks: (prev_task: UlongValue, next_task: UlongValue) =>
      BigInt(c.wasm_serialize_tasks(n(prev_task), n(next_task))),
    wasm_panic: (msg: UlongValue) => c.wasm_panic(n(msg)),
    wasm_dump_stacktrace: (stack_trace: UlongValue, max_size: UlongValue) =>
      c.wasm_dump_stacktrace(n(stack_trace), n(max_size)),
    __mmu_set_pt_base: (pt_base: UlongValue) => c.__mmu_set_pt_base(n(pt_base)),
    wasm_load_executable: (
      bin_start: UlongValue,
      bin_end: UlongValue,
      data_start: UlongValue,
      table_start: UlongValue,
      pt_base: UlongValue,
    ) =>
      BigInt(
        c.wasm_load_executable(n(bin_start), n(bin_end), n(data_start), n(table_start), n(pt_base)),
      ),
    wasm_user_mode_tail: (flow: UlongValue) => c.wasm_user_mode_tail(n(flow)),
    wasm_cpu_clock_get_monotonic: () => c.wasm_cpu_clock_get_monotonic(),
    wasm_random_get_bytes: (buffer: UlongValue, count: UlongValue) =>
      BigInt(c.wasm_random_get_bytes(n(buffer), n(count))),
    wasm_virtio_setup_queue: (
      dev: UlongValue,
      q: UlongValue,
      desc: UlongValue,
      avail: UlongValue,
      used: UlongValue,
      num: UlongValue,
    ) => c.wasm_virtio_setup_queue(n(dev), n(q), BigInt(desc), BigInt(avail), BigInt(used), n(num)),
    wasm_virtio_notify: (dev: UlongValue, q: UlongValue) => c.wasm_virtio_notify(n(dev), n(q)),
    wasm_virtio_get_features: (dev: UlongValue) => c.wasm_virtio_get_features(n(dev)),
    wasm_virtio_config_read: (dev: UlongValue, off: UlongValue, buf: UlongValue, len: UlongValue) =>
      c.wasm_virtio_config_read(n(dev), n(off), BigInt(buf), n(len)),
    wasm_virtio_config_write: (
      dev: UlongValue,
      off: UlongValue,
      buf: UlongValue,
      len: UlongValue,
    ) => c.wasm_virtio_config_write(n(dev), n(off), BigInt(buf), n(len)),
    wasm_virtio_reset: (dev: UlongValue) => c.wasm_virtio_reset(n(dev)),
  } satisfies { [K in keyof HostCallbacks]: unknown };
};

/// The user executable's `env` imports (see user_executable_setup()).
/// lib.dom's WebAssembly.ImportValue predates the exception-handling proposal
/// and omits WebAssembly.Tag (__cpp_exception), which engines accept as an
/// import; every other member is a standard ImportValue. It is an EnvImports
/// (dylink.ts) as written; the WebAssembly.instantiate call asserts it to the
/// lib's Imports, which has no room for the Tag.
type UserEnv = {
  memory: KernelMemory;
  __memory_base: UlongGlobal;
  __stack_pointer: UlongGlobal;
  __indirect_function_table: WebAssembly.Table;
  __table_base: UlongGlobal;
  __table_base32: WebAssembly.Global<"i32">;
  __wasm_syscall_0: SyscallFn;
  __wasm_syscall_1: SyscallFn;
  __wasm_syscall_2: SyscallFn;
  __wasm_syscall_3: SyscallFn;
  __wasm_syscall_4: SyscallFn;
  __wasm_syscall_5: SyscallFn;
  __wasm_syscall_6: SyscallFn;
  __wasm_abort: () => never;
  capture_stack: CaptureStack["importFn"];
  __cpp_exception: WebAssembly.Tag;
  logAPIs: () => void;
  __dlsym_time64: () => number;
  __cxa_thread_atexit_impl: () => number;
  __wasm_dl_probe: (bufPtr: UlongValue, bufLen: UlongValue, outPtr: UlongValue) => number;
  __wasm_dlopen: (
    bufPtr: UlongValue,
    bufLen: UlongValue,
    memoryBase: UlongValue,
    flags: UlongValue,
  ) => number;
  __wasm_dlsym: (handle: UlongValue, namePtr: UlongValue) => number;
  __wasm_ffi_call: (
    funcIndex: UlongValue,
    argPtr: UlongValue,
    retPtr: UlongValue,
    sigPtr: UlongValue,
    sigLen: UlongValue,
  ) => number;
  __lsan_disable: () => void;
  __lsan_enable: () => void;
  __lsan_ignore_object: () => void;
};
type UserImports = {
  env: UserEnv;
  "GOT.func": Record<string, UlongGlobal>;
  "GOT.mem": Record<string, UlongGlobal>;
};

/// The worker's end of the channel to kernel-host.ts.
interface HostPort {
  postMessage(message: WorkerMessage, transfer?: ArrayBuffer[]): void;
}

/// What init() reads: kernel-host.ts's InitMessage, with the memory64 grow()
/// (see KernelMemory) and the opt-in trace_syscalls debug flag, which the host
/// does not send by default (set it in the runner options for a debug session).
/// init() also reads user_executable before checking runner_type; a CPU
/// runner's message simply has none.
type WorkerInitMessage = InitMessage & {
  memory: KernelMemory;
  trace_syscalls?: boolean;
  user_executable?: UserExecutable | null;
};

(function (console) {
  let port: HostPort = self;
  let variant: string;
  let arch_bits: 32 | 64;
  let Ulong: (value: UlongValue) => UlongValue;
  let memory: KernelMemory | null = null; // Note: memory.buffer has to be re-accessed after growing the memory!
  let locks: TaskLocks | null = null;
  const text_decoder = new TextDecoder("utf-8");
  const text_encoder = new TextEncoder();

  // pc: report a worker's uncaught error/rejection to the host WITH its real
  // message + stack. A blob-URL module worker (the shape pc loads under COEP)
  // delivers an uncaught error to the parent as a DETAIL-LESS ErrorEvent, so the
  // host's worker.onerror can only log "[object Event]" and the boot would hang.
  // Capturing it here — where message/stack are intact — and cancelling the
  // event so the opaque one is suppressed lets the host surface a real cause.
  // Errors thrown BEFORE this handler registers still reach worker.onerror as a
  // backstop (kernel-host.js), so a failure is never silent.
  const reportFatal = (detail: unknown) => {
    try {
      self.postMessage({ method: "fatal", detail: String(detail) });
    } catch {}
  };
  // Browser worker only. The Node smoke harness shims `self` as a plain object
  // with no addEventListener (runtime/demo/node/worker-bootstrap.mjs), and the
  // detail-less-ErrorEvent problem this works around is browser-specific.
  if (typeof self.addEventListener === "function") {
    self.addEventListener("error", (e) => {
      reportFatal(stackOrMessage(e.error) || e.message || e);
      e.preventDefault();
    });
    self.addEventListener("unhandledrejection", (e) => {
      const r = e.reason;
      reportFatal(stackOrMessage(r) || r || "unhandledrejection");
    });
  }

  // pc (#139): per-syscall console tracing is a DEEP-DEBUG aid for bisecting
  // guest failures (Gate 0.2 surfaced silent -ENOMEM; Phase B located the fork
  // arity/signature-mismatch traps this way). It is OFF BY DEFAULT — emitting a
  // console.error per failing syscall AND per benign exec/sigreturn unwind
  // throttles the whole browser tab under a process-heavy workload (e.g. Nix
  // spawning hundreds of builder/helper processes wedged the UI for minutes).
  // When off, syscalls take the upstream zero-overhead path (no wrapper try/
  // catch, no logging). Enable for a debug session by setting `trace_syscalls`
  // in the worker init message (the init handler spreads `...options`).
  /// `e.message` when the thrown value has one (what `e && e.message` read).
  const message_of = (e: unknown): unknown =>
    (typeof e === "object" || typeof e === "function") && e !== null && "message" in e
      ? e.message
      : undefined;

  let trace_enabled = false;
  let syscall_trace_budget = 120;
  const syscall_traced =
    (fn: SyscallFn): SyscallFn =>
    (...args) => {
      let r;
      try {
        r = fn(...args);
      } catch (e) {
        // A wasm "function signature mismatch" trap here means the user called
        // wasm_syscall_N for a syscall whose kernel handler has a different arity
        // (call_indirect type check fails). The wrappers are (sp, tp, nr,
        // arg0..argN), so nr is args[2]. Skip the BENIGN exec/sigreturn unwind
        // exceptions (host glue control flow) — only real traps are interesting.
        if (!/should be ignored/.test(String(message_of(e) || e))) {
          console.error(
            `[user-exec ${runner_name}] TRAP at syscall nr=${args[2]} args=[${args.slice(3).map(String).join(", ")}] : ${e}`,
          );
        }
        throw e;
      }
      const rn = Number(r);
      // Trace failing user syscalls (budgeted; the budget resets on each exec —
      // see wasm_load_executable — so boot/shell noise can't starve the binary
      // under investigation). The wrappers are (sp, tp, nr, ...), so nr is args[2].
      if (rn < 0 && rn > -4096 && syscall_trace_budget > 0) {
        syscall_trace_budget--;
        console.error(
          `[user-exec ${runner_name}] syscall nr=${args[2]} = ${rn} args=[${args.slice(3).map(String).join(", ")}]`,
        );
      }
      return r;
    };
  /// The user's syscall import: `fn` itself (the upstream path), or the tracing
  /// wrapper when init enabled tracing. init() sets trace_enabled before any
  /// user executable's imports are built.
  const syscall_logged = (fn: SyscallFn): SyscallFn => (trace_enabled ? syscall_traced(fn) : fn);
  const reset_syscall_trace = () => {
    syscall_trace_budget = 120;
  };

  /// A string denoting the runner name (same as Worker name), useful for debugging.
  let runner_name = "[Unknown]";

  // pc (worker #7, xchat-irc-setup spawn-corruption investigation): gated debug
  // logging for the exec/task-creation path, OFF BY DEFAULT (same posture as
  // trace_syscalls above — this is a diagnostic aid, not a permanent trace).
  // Enable with SPAWN_DEBUG=1 in the environment of the Node harness (worker_
  // threads inherit process.env, so no init-message plumbing is needed for the
  // Node smokes this was built to drive; a browser session has no process.env
  // and this stays silent there). Logs, per exec/task-create: the binary's
  // data_start/table_start/pt_base + byte range, and every memory.grow() call
  // (old/new page count) — the exact facts needed to tell whether a NEW task's
  // data segment lands inside the byte range still occupied by another live
  // task's .data (the hypothesis behind the real Xvfb Popen()->posix_spawn()
  // .data corruption: ProcVector[] correct before the spawn, corrupted right
  // after, before the child produced any output — see userspace/spawn-canary-
  // test.c's file comment for the full case history).
  const SPAWN_DEBUG = typeof process !== "undefined" && !!(process.env && process.env.SPAWN_DEBUG);
  const sdbg = (...args: unknown[]) => {
    if (SPAWN_DEBUG) console.error(`[spawn-dbg ${runner_name}]`, ...args);
  };

  /// pc (#128 MMU boot speed): content-keyed cache of compiled user-executable
  /// Modules, seeded from the host at worker creation (init message). Under the
  /// software MMU EVERY exec must instrument the binary (softmmu-pass over a
  /// multi-MB wasm) + compile it — seconds per exec — and a shell-heavy boot
  /// spawns the SAME busybox dozens of times, each in a FRESH worker, so nothing
  /// was ever reused (the boot took minutes and CI timed out once the #166
  /// crashes were fixed). WebAssembly.Module is structured-cloneable and clones
  /// share compiled code, so the host holds the canonical cache and each new
  /// worker gets a snapshot; a miss here instruments+compiles locally and posts
  /// the module back (exec_module_add) for all future workers. Keyed on a
  /// 2xFNV-1a content hash + length of the PRE-instrument bytes (instrumentation
  /// is deterministic, so equal inputs => equal instrumented module).
  let exec_modules: Map<string, ExecModuleEntry> = new Map();
  const EXEC_MODULES_MAX = 64;
  const exec_hash = (bytes: Uint8Array) => {
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x01000193 | 0;
    for (let i = 0; i < bytes.length; i++) {
      h1 = (Math.imul(h1 ^ bytes[i], 0x01000193) | 0) >>> 0;
      h2 = (Math.imul(h2 ^ bytes[i], 0x0100019b) | 0) >>> 0;
    }
    return h1.toString(16) + ":" + h2.toString(16) + ":" + bytes.length;
  };

  /// SAB-backed storage for last process in switch_to (when it returns back from another task).
  let switch_to_last_task: Uint32Array | null = null;

  /// The vmlinux exports, to handle boot, idle, kthreads and syscalls etc.
  let vmlinux_exports: VmlinuxExports | null = null;

  /// The user executable (if any) to run when we're not in vmlinux.
  let user_executable: Promise<WebAssembly.Module> | null = null;
  let user_executable_params: UserExecutableParams | null = null;

  /// The user executable's instance and exports, or null. Try using the program in the promise over this one if possible.
  let user_executable_program: UserProgram | null = null;
  let user_executable_imports: UserImports | null = null;

  /// pc (#126 Track C / #130): per-process dynamic linking (dlopen/dlsym).
  /// dyn_loader is built LAZILY on the first dl host-import call (parsing the
  /// main image's export/elem sections costs a few ms on a huge --export-all
  /// binary; processes that never dlopen pay nothing). user_executable_range
  /// is the main binary's byte range in the SHARED kernel memory (the same
  /// range the exec/clone ABI already passes around — the kernel keeps it
  /// alive for the process lifetime), used to parse the main module's symbol
  /// tables. dyn_replay carries a cloning parent's side-module snapshot into
  /// this (child) worker; it is replayed right after the user instance exists,
  /// before any user code runs (Track 0 §4 step 3).
  let dyn_loader: DynamicLoader | null = null;
  let dyn_replay: DynSnapshot | null = null;
  let user_executable_range: { bin_start: number; bin_end: number } | null = null;

  /// pc (#130): the per-process runtime-FFI trampoline cache (runtime/
  /// ffi-codegen.js) — built lazily on the first __wasm_ffi_call, sharing this
  /// process's Memory + function table.
  let ffi_trampolines: FfiTrampolines | null = null;

  /// Flag that a clone callback should be called instead of _start().
  /// (ret_from_fork's i32 result once the task has run, hence the number.)
  let should_call_clone_callback: boolean | number = false;

  /// pc (#129 MMU fork): nonzero when THIS worker's task is a fork child — the
  /// asyncify ctl pointer to REWIND at first run (fork() returns 0 there)
  /// instead of _start()ing. Set from the create message, consumed once.
  let fork_rewind_ctl = 0;
  /// What capture_stack returns on the REWIND side: the child pid in a forking
  /// parent (set from wasm_fork_current's return), 0 in a fork child. Read
  /// lazily by the capture fn below.
  let fork_result = 0;
  /// The env.capture_stack host import (runtime/asyncify.js) — the musl 0010
  /// _Fork seam calls it; asyncify unwinds the caller's stack and the run loop
  /// (run_user_entry) drives the kernel clone + the dual rewind. One fn per
  /// worker; late-binds the instance (exec replaces it).
  let capture_stack: CaptureStack | null = null;

  /// pc (#128/#129): THIS worker's own page-table root — the pt_base baked into
  /// its user instance's __mmu_pt_base at instantiation (its task's mm->pgd).
  /// IMMUTABLE for the life of the instance (a task's own pgd never changes; an
  /// exec re-instantiates and re-bakes). The kernel's switch_mm calls the host
  /// import __mmu_set_pt_base(next->pgd) on EVERY context switch, and that runs
  /// in whatever worker is executing the scheduler — including THIS worker when
  /// its task schedules OUT (switch_mm(self, next) sets our instance's global to
  /// `next`'s pgd, then we park). Nothing cross-worker restores it, so on resume
  /// we must re-apply our OWN root or the instrumented user code walks the wrong
  /// table and every access faults forever (the #129 two-user-task fork bug —
  /// single-task A2 smokes never switch between two user tasks, so never hit it).
  let own_pt_base = 0;

  /// #175 (MMU fork+exec): set true immediately before the kernel's wasm_collapse()
  /// export is called to abandon the user call stack after exec() (see
  /// wasm_user_mode_tail below). wasm_collapse() raises a GENUINE wasm trap
  /// (unreachable), which — unlike the legacy host JS Trap throw — is NOT catchable
  /// by user wasm-EH catch/catch_all (nix's fork child wraps execve in catch(...),
  /// which SWALLOWED the JS-throw collapse → old code on the new address space →
  /// SIGSEGV, #175). The trap surfaces at run_user_entry as a RuntimeError; this flag
  /// tells user_executable_error it is the deliberate exec collapse, not a crash.
  /// Only MMU-fork kernels export wasm_collapse; NOMMU keeps the JS-throw path.
  let reload_pending = false;

  const V8Error: V8ErrorConstructor = Error;

  /// A value a code path cannot run without: the old code would have thrown a
  /// TypeError on null/undefined here, so throw a clear error instead.
  const required = <T>(value: T | null | undefined, what: string): T => {
    if (value === null || value === undefined)
      throw new Error(`[Runner ${runner_name}] ${what} is not available`);
    return value;
  };
  /// The shared kernel memory (set by init() before any wasm runs).
  const kernel_memory = (): KernelMemory => required(memory, "kernel memory");
  /// The vmlinux exports (set once vmlinux_setup() has instantiated it).
  const vmlinux = (): VmlinuxExports => required(vmlinux_exports, "vmlinux instance");
  /// The current user image's instance and exports, imports and load params.
  const user_program = (): UserProgram =>
    required(user_executable_program, "user executable instance");
  const user_imports = (): UserImports =>
    required(user_executable_imports, "user executable imports");
  const user_params = (): UserExecutableParams =>
    required(user_executable_params, "user executable params");

  /// Why a Trap was thrown (see the throw sites and user_executable_error).
  type TrapKind = "panic" | "reload_program" | "signal_return";

  /// An exception type used to abort part of execution (useful for collapsing the call stack of user code).
  class Trap extends Error {
    declare kind: TrapKind;
    constructor(kind: TrapKind) {
      super("This exception should be ignored. It is part of Linux/Wasm host glue.");
      V8Error.captureStackTrace && V8Error.captureStackTrace(this, Trap);
      this.name = "Trap";
      this.kind = kind;
    }
  }

  const log = (message: string | undefined) => {
    port.postMessage({
      method: "log",
      message: "[Runner " + runner_name + "]: " + message,
    });
  };

  // pc (#139 Gate 0.2): the required initial size of a user binary's imported
  // __indirect_function_table, parsed from its import section. Instantiate
  // fails ("table import is smaller than initial N") if the provided table is
  // smaller than the binary declares, and big programs blow past any fixed
  // guess — clang.wasm needs ~27k entries vs the 4096 previously hardcoded.
  // Returns 0 when no table import exists (caller keeps a sane floor).
  const table_import_initial = (bytes: Uint8Array) => {
    const uleb = (i: number): [number, number] => {
      let r = 0,
        s = 0,
        b;
      do {
        b = bytes[i++];
        r += (b & 0x7f) * 2 ** s;
        s += 7;
      } while (b & 0x80);
      return [r, i];
    };
    let i = 8; // magic + version
    while (i < bytes.length) {
      const id = bytes[i++];
      let size;
      [size, i] = uleb(i);
      if (id !== 2) {
        i += size;
        continue;
      }
      let n;
      [n, i] = uleb(i);
      for (let k = 0; k < n; k++) {
        let len;
        [len, i] = uleb(i);
        i += len; // module name
        [len, i] = uleb(i);
        i += len; // field name
        const kind = bytes[i++];
        if (kind === 0) {
          // function: type index
          [, i] = uleb(i);
        } else if (kind === 1) {
          // table: reftype + limits — what we came for
          i++;
          i++; // the limits' flags byte
          let initial;
          [initial, i] = uleb(i);
          return initial;
        } else if (kind === 2) {
          // memory: limits
          const flags = bytes[i++];
          [, i] = uleb(i);
          if (flags & 1) [, i] = uleb(i);
        } else if (kind === 3) {
          // global: valtype + mutability
          i += 2;
        } else if (kind === 4) {
          // tag: attribute + type index
          i++;
          [, i] = uleb(i);
        }
      }
      return 0;
    }
    return 0;
  };

  /// pc (#130): build the per-process dynamic loader on first use — parse the
  /// main image's export/elem/dynsym sections from its byte range in shared
  /// kernel memory and register it as handle 1. Requires the user instance to
  /// exist (dl imports only fire from running user code; the replay path runs
  /// right after instantiation).
  const ensure_dyn_loader = () => {
    if (!dyn_loader) {
      dyn_loader = new DynamicLoader({
        memory: kernel_memory(),
        table: user_imports().env.__indirect_function_table,
        baseEnv: user_imports().env,
        archBits: arch_bits,
        log: (m) => log(m),
        mmu: own_pt_base
          ? {
              ptBase: own_pt_base,
              syscall2: user_imports().env.__wasm_syscall_2,
              stackPointer: user_imports().env.__stack_pointer,
              // An MMU image is softmmu-instrumented, and the pass refuses one
              // without __get_tls_base (#179).
              getTlsBase: required(user_program().exports.__get_tls_base, "__get_tls_base export"),
            }
          : undefined,
      });
      const range = required(user_executable_range, "user executable range");
      dyn_loader.registerMain({
        instance: user_program().instance,
        bytes: new Uint8Array(kernel_memory().buffer).subarray(range.bin_start, range.bin_end),
        memoryBase: Number(user_params().data_start),
        tableBase: Number(user_params().table_start),
      });
    }
    return dyn_loader;
  };

  /// pc (#130): the runtime-FFI trampoline cache, over this process's Memory +
  /// function table (the same table dlopen'd modules install into).
  const ensure_ffi = () => {
    if (!ffi_trampolines) {
      ffi_trampolines = new FfiTrampolines({
        memory: kernel_memory(),
        table: user_imports().env.__indirect_function_table,
        mmu: own_pt_base
          ? {
              ptBase: own_pt_base,
              syscall2: user_imports().env.__wasm_syscall_2,
              stackPointer: user_imports().env.__stack_pointer,
              // As in ensure_dyn_loader: an MMU image always exports it.
              getTlsBase: required(user_program().exports.__get_tls_base, "__get_tls_base export"),
            }
          : undefined,
      });
    }
    return ffi_trampolines;
  };

  /// Get a JS string object from a (nul-terminated) C-string in a Uint8Array.
  const get_cstring = (memory: WebAssembly.Memory, index: number) => {
    const memory_u8 = new Uint8Array(memory.buffer);
    let end;
    for (end = index; memory_u8[end]; ++end); // Find terminating nul-character.
    return text_decoder.decode(memory_u8.slice(index, end));
  };

  const lock_wait = (lock: LockName) => {
    const l = required(locks, "task locks");
    Atomics.wait(l._memory, l[lock], 0);
    Atomics.store(l._memory, l[lock], 0);
  };

  const serialize_me = () => {
    // Wait for some other task or CPU to wake us up.
    lock_wait("serialize");
    // pc (#128/#129): our task is resuming on THIS worker. Restore our own
    // page-table root — a switch_mm while we were scheduled out (ours, when we
    // parked, or another worker's) may have written a foreign pgd into our
    // instance's __mmu_pt_base. Re-apply the baked root so the instrumented
    // user code we're about to return to walks OUR table. No-op for tasks
    // without a softmmu instance (idle/kthreads, own_pt_base 0).
    if (own_pt_base && user_executable_program && user_executable_program.exports.__mmu_pt_base) {
      user_executable_program.exports.__mmu_pt_base.value = own_pt_base;
    }
    return required(switch_to_last_task, "last_task store")[0]; // last_task was written by the caller just prior to waking.
  };

  /// Wayland Phase 1 (1b): cross-worker virtio queue-layout store (SAB),
  /// attached in init(). Shared so a queue set up on the boot worker is
  /// serviceable from a userspace task worker.
  let virtio_queues: SharedQueues | null = null;

  /// squashfs image bytes for the seed BlkDevice (VW_DEV_BLK=3); set from the
  /// boot message in init(). Zero-length when no squashfs was provided (--no-nix).
  let squashfsImage: Uint8Array = new Uint8Array(0);
  /// #177: RW state-disk image + dirty bitmap (VW_DEV_BLK_STATE=1 → /dev/vdb).
  /// SharedArrayBuffer views handed in via the boot message; absent → no state
  /// disk (installer-only / busybox boots).
  let stateDiskImage: Uint8Array | null = null;
  let stateDiskDirty: Uint8Array | null = null;

  /// Wayland Phase 1 (1a/1b): the JS virtio device models for the `virtio_wasm`
  /// transport, keyed by the host device index `dev` the guest passes in every
  /// import call. Lazily built on first use because they need the guest's
  /// raise_interrupt export (only available once vmlinux_exports exists; the
  /// kick comes from the CPU-0 worker, which holds the same shared `memory`).
  /// The transport assigns dev=0 to virtio_wl and (since ABI 12 / #177) dev=1 to
  /// the RW state blk (reclaiming the echo self-test slot), with
  /// irq = VIRTIO_WASM_IRQ_BASE(8) + dev (see drivers/virtio/virtio_wasm.c).
  ///
  /// CPU-0 RULE (1a finding, now owned by VirtioWasmDevice): pc boots maxcpus=1,
  /// so CPU 0 is the only online CPU; the kernel's nominal IRQ_CPU=1 idle loop
  /// never runs (raise_interrupt(1,…) sets a bit nobody reads). Every device
  /// derives its interrupt-target CPU from the online mask (default {0}) — when
  /// a task blocks (wait_for_completion), CPU 0's idle task runs arch_cpu_idle(),
  /// memory.atomic.wait64's on raised_irqs[0], and dispatches on wake.
  const VW_DEV_WL = 0;
  // #177: RW state disk (/dev/vdb). Reclaims host index 1 from VW_DEV_ECHO.
  const VW_DEV_BLK_STATE = 1;
  const VW_DEV_NET = 2;
  const VW_DEV_BLK = 3;
  // Issue #10 option 3: virtio-vsock — AF_VSOCK socket channel for the /Ctl
  // bridge. Pinned to host index 7 (must match kernel patch 0020's `VW_DEV_VSOCK
  // = 7` and kernel-host.js). Like virtio-9p, the host socket API is async +
  // main-thread, so the worker instance only answers the synchronous transport
  // probes (features/config/setup) and forwards the kick.
  const VW_DEV_VSOCK = 7;
  // Issue #145: virtio-snd — the guest's sound card (stock mainline
  // sound/virtio driver, CONFIG_SND_VIRTIO). Pinned to host index 6 (the
  // previously-unused slot between the 9P channels and vsock; must match kernel
  // patch 0027's `VW_DEV_SND = 6` and kernel-host.js). The PCM sink
  // (AudioWorklet / smoke assertions) is main-thread, so the worker instance
  // only answers the synchronous transport probes and forwards the kick.
  const VW_DEV_SND = 6;
  // Issue #10: virtio-9p channels — one virtio device per 9P mount/connection.
  // Device index, mount tag, and connection id (cid, for per-connection state
  // isolation in the shared 9P server) MUST match kernel patch 0018's enum and
  // the host side (kernel-host.js). The worker instance only answers the
  // synchronous transport probes (features/config/setup) and forwards the kick;
  // the main-thread instance does the async server round-trip + IRQ self-wake.
  const VW_DEV_9P = [
    { dev: 4, tag: "yoreroot", cid: 1 }, // VW_DEV_9P_ROOT — Yore VFS export (aname "/")
    { dev: 5, tag: "nixcache", cid: 2 }, // VW_DEV_9P_NIXCACHE — nix binary cache
    { dev: 16, tag: "linuxroot", cid: 3 }, // VW_DEV_9P_LINUXROOT — 9P guest root (pc#2562, IRQ 32)
    { dev: 17, tag: "nixstore", cid: 4 }, // VW_DEV_9P_NIXSTORE — RO cache=loose /nix/store (pc#2562, IRQ 33)
  ];
  const ninepVirtioByDev = new Map(VW_DEV_9P.map((d) => [d.dev, d]));
  // Issue #10 (option 2) / #83: virtio-console — the guest's consoles on the
  // stock mainline virtio-console driver (now the SOLE console path; hvc_wasm is
  // retired). The transport registers CONSOLE_DEVICES single-port console devices
  // at host indices CONSOLE_BASE..CONSOLE_BASE+CONSOLE_DEVICES-1 (kernel patch
  // 0019), one synchronous hvc line each. Like virtio-9p, the worker instance only
  // answers the synchronous transport probes and FORWARDS the kick (with the dev
  // index); the main-thread instance owns the sink (guest output) + input buffer
  // (host input) per console and raises the completion IRQ via the raised_irqs
  // self-wake.
  const isConsoleDev = (id: number) => id >= CONSOLE_BASE && id < CONSOLE_BASE + CONSOLE_DEVICES;

  // raised_irqs[0] address is per-cpu-fixed post-boot; publish it once for the
  // main-thread self-wake (shared by virtio-wl/net AND virtio-9p — so 9P works
  // even on a boot with no wayland device to publish it).
  let raised_irqs_published = false;
  const publish_raised_irqs_addr = () => {
    if (raised_irqs_published) return;
    try {
      const fn = vmlinux().wasm_raised_irqs_ptr;
      if (typeof fn === "function") {
        port.postMessage({ method: "wayland_irq_addr", addr: Number(fn(0)) >>> 0 });
        raised_irqs_published = true;
      } else {
        log("[virtio] wasm_raised_irqs_ptr export missing (stale vmlinux?) — idle wake off");
      }
    } catch (e) {
      log("[virtio] wasm_raised_irqs_ptr failed: " + e);
    }
  };

  /// A buffer this worker transfers to the host. The devices hand over
  /// .slice()/Uint8Array.from() copies, which own a plain ArrayBuffer; a
  /// SharedArrayBuffer cannot be transferred (postMessage would throw a
  /// DataCloneError), so say so clearly instead.
  const transferable = (buffer: ArrayBufferLike): ArrayBuffer => {
    if (!(buffer instanceof ArrayBuffer)) {
      throw new Error(`[Runner ${runner_name}] cannot transfer a shared buffer to the host`);
    }
    return buffer;
  };

  const virtio_devices: Map<number, VirtioWasmDevice> = new Map();
  const get_virtio_device = (dev: number): VirtioWasmDevice | null | undefined => {
    const id = dev >>> 0;
    let d = virtio_devices.get(id);
    if (!d && vmlinux_exports && virtio_queues) {
      const common: VirtioWasmDeviceOptions & { waylandBridge?: WaylandBridge } = {
        dev: id,
        irq: virtioWasmIrq(id),
        memory: kernel_memory(),
        raiseInterrupt: (cpu, irq) => vmlinux().raise_interrupt(cpu, irq),
        onlineCpus: [0], // maxcpus=1
        sharedQueues: virtio_queues,
        log: (m) => log(m),
      };
      if (id === VW_DEV_WL) {
        // Wayland Phase 4f: the virtio_wl device runs in THIS worker, but the
        // Greenfield compositor is on the MAIN thread. A guest VFD_SEND's wayland
        // bytes are posted OUT to the host FIRE-AND-FORGET; the guest's SEND
        // completes on the synchronous OUT ack the device writes back. The
        // compositor's server→client response (replies, configure, pointer/keyboard
        // events, frame callbacks, keymap fd) arrives LATER, asynchronously, over
        // the IN queue — the MAIN thread injects it directly (host-side WlDevice +
        // raised_irqs self-wake), so this worker never blocks and there is NO SAB
        // reply channel. This replaced the 2b/2c synchronous SAB round-trip, whose
        // bounded deferred-flush window dropped steady-state frame callbacks (they
        // fired after the window and were written to a closed reply slot), stalling
        // animation. Wayland events are inherently async, so a synchronous "reply
        // to this SEND" was the wrong model. Single producer per direction: worker
        // owns OUT, host owns IN.
        common.waylandBridge = {
          sendOut: (clientId, data, fds) => {
            // A shm fd crosses as its place in shared memory; a guest pipe as
            // its vfd id ({ pipe }), for the host to write into.
            const fdViews = fds.map((v) =>
              v instanceof Uint8Array ? { byteOffset: v.byteOffset, length: v.byteLength } : v,
            );
            port.postMessage({
              method: "wayland_out",
              dev: id,
              clientId: clientId >>> 0,
              buffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
              fds: fdViews,
            });
          },
          // The guest refilled the IN avail ring; the host owns IN delivery, so
          // tell it to flush anything it deferred for lack of a free inbuf.
          onInRefill: () => port.postMessage({ method: "wayland_in_refill", dev: id }),
          // The guest closed a ctx vfd (its Wayland client exited) — let the host
          // tear down the matching server-side client now.
          onClose: (clientId) =>
            port.postMessage({ method: "wayland_close", dev: id, clientId: clientId >>> 0 }),
          // The guest wrote into, or closed, a pipe the host created (the
          // compositor reading a guest clipboard selection).
          onPipeData: (pipe, data) => {
            const buffer = transferable(data.buffer);
            port.postMessage({ method: "wayland_pipe_data", dev: id, pipe: pipe >>> 0, buffer }, [
              buffer,
            ]);
          },
          onPipeClose: (pipe) =>
            port.postMessage({ method: "wayland_pipe_close", dev: id, pipe: pipe >>> 0 }),
          // A guest pipe opened or closed: the host writes only into open ones.
          onGuestPipe: (pipe, open) =>
            port.postMessage({ method: "wayland_guest_pipe", dev: id, pipe: pipe >>> 0, open }),
        };
        d = new WlDevice(common);
        // Wayland (idle wake): hand the main thread the address of raised_irqs[0]
        // so it can deliver an unsolicited server→client event to a FULLY IDLE
        // guest by replicating raise_interrupt() (OR irq bit + memory.atomic.notify
        // on this word) directly on shared memory — the parked idle Worker can't
        // run JS to service an async `wayland_in` postMessage (the 4e finding).
        publish_raised_irqs_addr();
      } else if (ninepVirtioByDev.has(id)) {
        // Issue #10: virtio-9p channel. The 9P server is async + main-thread, but
        // this kick lands on a task worker — so the worker-side device only
        // answers the synchronous transport probes (getFeatures/configRead via the
        // base ctor + tag) and FORWARDS the notify to the main thread, where the
        // host instance runs server.handle() and raises the completion IRQ via the
        // raised_irqs self-wake. Publish that wake address (9P needs it even with
        // no wayland device present).
        const m = required(ninepVirtioByDev.get(id), "9P channel " + id); // has(id) above
        d = new NinePVirtioDevice({
          ...common,
          tag: m.tag,
          cid: m.cid,
          forwardNotify: (dev, q) => port.postMessage({ method: "virtio9p_notify", dev, q }),
        });
        publish_raised_irqs_addr();
      } else if (isConsoleDev(id)) {
        // Issue #83: a single-port virtio-console console device. Like virtio-9p,
        // the sink (guest output) + input buffer (host input) are on the MAIN
        // thread, but this kick lands on a task worker — so the worker-side device
        // only answers the synchronous transport probes (getFeatures = 0 → the
        // guest's non-multiport path registers hvc SYNCHRONOUSLY at probe; queue
        // setup via the base ctor) and FORWARDS the notify (with the dev index) to
        // the main thread, where the host instance drains the transmitq / delivers
        // receiveq input and raises the completion IRQ via the raised_irqs
        // self-wake. Publish the wake address (the console needs it for host->guest
        // input).
        d = new ConsoleVirtioDevice({
          ...common,
          forwardNotify: (dev, q) => port.postMessage({ method: "virtioconsole_notify", dev, q }),
        });
        publish_raised_irqs_addr();
      } else if (id === VW_DEV_BLK_STATE) {
        // #177: RW installed-system disk. Image + dirty bitmap are SABs from
        // the host init message (shared across every worker). Host always
        // provides at least a 1 MiB stub when the caller omitted stateDisk —
        // never allocate a private buffer here (mkfs on one worker / mount on
        // another would see different bytes). Dirty bits use Atomics (blk-disk.js)
        // so concurrent task-worker kicks cannot lose a mark.
        const image =
          stateDiskImage && stateDiskImage.byteLength ? stateDiskImage : new Uint8Array(0);
        d = new BlkDevice({
          ...common,
          image,
          readOnly: false,
          dirtyBitmap: stateDiskDirty ?? undefined, // BlkDevice treats both as "none"
          onDirty: () => port.postMessage({ method: "blk_dirty", dev: id }),
        });
      } else if (id === VW_DEV_NET) {
        // virtio-net: this worker owns the TX queue (guest egress). Each frame
        // the guest transmits is posted FIRE-AND-FORGET to the main thread,
        // which enqueues it on handle.net.readable. RX (host→guest) is driven
        // by the MAIN-thread NetDevice (kernel-host hostNet()) over the same
        // shared queue-layout SAB + raised_irqs self-wake, so a parked idle CPU
        // is woken without this worker servicing a postMessage (the wl pattern).
        const net = new NetDevice({
          ...common,
          mac: Uint8Array.of(0x52, 0x54, 0x00, 0xcb, 0x00, 0x02),
        });
        net.setFrameSink((frame) => {
          const buffer = transferable(frame.buffer);
          port.postMessage({ method: "net_out", dev: id, frame: buffer }, [buffer]);
        });
        d = net;
      } else if (id === VW_DEV_BLK) {
        // Read-only base-system squashfs, handed in via the boot message.
        // squashfsImage is a 0-length Uint8Array when absent (--no-nix boot).
        d = new BlkDevice({ ...common, image: squashfsImage });
      } else if (id === VW_DEV_VSOCK) {
        // Issue #10 option 3: virtio-vsock. The host socket API (the /Ctl
        // bridge) is async + main-thread, but this kick lands on a task worker —
        // so the worker-side device only answers the synchronous transport
        // probes (getFeatures/configRead serving the guest CID, via the base
        // ctor) and FORWARDS the notify to the main thread, where the host
        // instance runs the vsock protocol + raises the completion IRQ via the
        // raised_irqs self-wake. Publish that wake address (vsock needs it like
        // 9P, even with no wayland device present).
        d = new VsockVirtioDevice({
          ...common,
          forwardNotify: (dev, q) => port.postMessage({ method: "virtiovsock_notify", dev, q }),
        });
        publish_raised_irqs_addr();
      } else if (id === VW_DEV_SND) {
        // Issue #145: virtio-snd. The PCM sink (AudioWorklet in pc, the smoke
        // test's recorder in node) is main-thread-bound, but this kick lands on
        // a task worker — so the worker-side device only answers the synchronous
        // transport probes (getFeatures/configRead serving the stream counts,
        // via the base ctor) and FORWARDS the notify to the main thread, where
        // the host instance parses the control/tx traffic, feeds the sink, and
        // raises the completion IRQ via the raised_irqs self-wake.
        d = new SndVirtioDevice({
          ...common,
          forwardNotify: (dev, q) => port.postMessage({ method: "virtiosnd_notify", dev, q }),
        });
        publish_raised_irqs_addr();
      } else {
        log(`[virtio] import for unknown device index ${id}`);
        return null;
      }
      virtio_devices.set(id, d);
    }
    return d;
  };

  /// Callbacks from within Linux/Wasm out to our host code (cpu is not neccessarily ours).
  const host_callbacks: HostCallbacks = {
    /// Start secondary CPU.
    wasm_start_cpu: (cpu, idle_task) => {
      // New web workers cannot be spawned from within a Worker in most browsers. It can currently not be spawned from
      // within a SharedWorker in any browser. Do it on the main thread instead.
      port.postMessage({ method: "start_secondary", cpu: cpu, idle_task: idle_task });
    },

    /// Stop secondary CPU (rather abruptly).
    wasm_stop_cpu: (cpu) => {
      port.postMessage({ method: "stop_secondary", cpu: cpu });
    },

    /// Creation of tasks on our end. Runs them too.
    wasm_create_and_run_task: (
      prev_task,
      new_task,
      name,
      bin_start,
      bin_end,
      data_start,
      table_start,
      pt_base,
      fork_ctl,
    ) => {
      // Tell main to create the new task, and then run it for the first time!
      port.postMessage({
        method: "create_and_run_task",
        prev_task: prev_task,
        new_task: new_task,
        name: get_cstring(kernel_memory(), name),

        // For user tasks, there is user code to load first before trying to run
        // it. pc (new exec ABI): pass the binary's byte range in the SHARED
        // kernel memory; the spawned worker compiles it from shared memory.
        user_executable: bin_start
          ? {
              bin_start: bin_start,
              bin_end: bin_end,
              data_start: data_start,
              table_start: table_start,
              // pc (#128): the new task's page-table root (its mm's pgd).
              pt_base: Number(pt_base || 0),
              // pc (#129 MMU fork): the asyncify fork control-buffer pointer.
              // Nonzero ONLY for a fork child (stamped by wasm_fork_current,
              // consumed once by __switch_to): the child worker REWINDS the
              // captured fork() stack at this ctl — fork() returns 0 there —
              // instead of _start()ing a fresh program.
              fork_ctl: Number(fork_ctl || 0),
              // pc (#130): the parent's dynamic-linking state (side modules +
              // table-op log). Module instances + the wasm table are engine
              // objects OUTSIDE linear memory, so the CLONE_VM-shared memory
              // does NOT carry them — the child worker must REPLAY them to
              // reproduce the exact table layout the parent's function-pointer
              // values (table indices, living in shared memory) refer to.
              dyn: dyn_loader && dyn_loader.opLog.length > 0 ? dyn_loader.snapshot() : null,
            }
          : null,
      });

      // Serialize this (old) task.
      return serialize_me();
    },

    /// Remove a task created by wasm_create_and_run_task().
    wasm_release_task: (dead_task) => {
      port.postMessage({
        method: "release_task",
        dead_task: dead_task,
      });
    },

    /// Serialization of tasks (idle tasks and before SMP is started).
    wasm_serialize_tasks: (prev_task, next_task) => {
      // Notify the next task that it can run again.
      port.postMessage({
        method: "serialize_tasks",
        prev_task: prev_task,
        next_task: next_task,
      });

      // Serialize this (old) task.
      return serialize_me();
    },

    /// Kernel panic. We can't proceed.
    wasm_panic: (msg) => {
      const message = "Kernel panic: " + get_cstring(kernel_memory(), msg);
      console.error(message);
      log(message);

      // This will stop execution of the current task.
      throw new Trap("panic");
    },

    /// Dump a stack trace into a text buffer. (The exact format is implementation-defined and varies by browser.)
    wasm_dump_stacktrace: (stack_trace, max_size) => {
      try {
        throw new Error();
      } catch (error) {
        if (!(error instanceof Error)) throw error; // it is the Error thrown just above
        const memory_u8 = new Uint8Array(kernel_memory().buffer);
        const encoded = text_encoder.encode(error.stack).slice(0, max_size - 1);
        memory_u8.set(encoded, stack_trace);
        memory_u8[stack_trace + encoded.length] = 0;
      }
    },

    /// pc (#128 software MMU): the MMU kernel's switch_mm/activate_mm hands
    /// over the incoming mm's page-table root. Each task's image already
    /// carries its own root (applied to its __mmu_pt_base global at
    /// instantiation from pt_base), so this is a write-through for the
    /// CURRENT worker's image only — exec's activate_mm fires before
    /// wasm_load_executable re-passes the same root, and any future pgd
    /// change lands here. NOMMU kernels never import it (--import-undefined
    /// materializes it only in MMU vmlinux builds).
    __mmu_set_pt_base: (pt_base) => {
      const v = Number(pt_base || 0);
      if (user_executable_params) user_executable_params.pt_base = v;
      if (user_executable_program && user_executable_program.exports.__mmu_pt_base) {
        user_executable_program.exports.__mmu_pt_base.value = v;
      }
    },

    /// Replace the currently executing image (kthread spawning init, or user process) with a new user process image.
    /// pc (new exec ABI): `bin_start`/`bin_end` are now a byte range in the
    /// SHARED kernel memory (binfmt_wasm places the user binary there); compile
    /// it straight from that range. No host Module cache / key resolution.
    ///
    /// RETURNS 0 when the image is loaded, nonzero when the host REJECTS it —
    /// #179 hardening. A binary the host cannot run (e.g. the software-MMU
    /// instrumentation pass refuses one that does not export __get_tls_base) used
    /// to throw here; the rejection then surfaced from the promise chain with no
    /// kernel context, and raise_exception() -> make_task_dead() PANICKED the
    /// guest ("Aiee, killing interrupt handler!") — one bad user binary killed the
    /// system. Now start_thread() sees the status and kills just that task (see
    /// kernel.nix postPatch). NOT an ENGINE_ABI change: only an existing import's
    /// return type moves, so an old kernel discards the value and a new kernel on
    /// an old engine reads undefined-coerced-to-0 = "loaded" — i.e. both mixes keep
    /// the previous behaviour. See abi.js's NOT-A-BUMP note.
    ///
    /// Only SYNCHRONOUSLY detectable rejections are reported: the instrument pass
    /// and the table-size probe run inline here, whereas WebAssembly.compile is a
    /// promise, so a malformed-module compile error still takes the old late path.
    /// That is the bound of this fix, not an oversight — #179's class (a missing
    /// required import/export) is exactly the synchronous one.
    wasm_load_executable: (bin_start, bin_end, data_start, table_start, pt_base) => {
      reset_syscall_trace(); // pc (#139): re-arm the per-exec syscall-trace budget
      // pc (#130): a fresh program image — drop the old image's dynamic-linking
      // state (side modules die with the image, like an ELF exec) and remember
      // the new image's byte range for the lazy loader.
      dyn_loader = null;
      dyn_replay = null;
      ffi_trampolines = null;
      user_executable_range = { bin_start, bin_end };
      let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(kernel_memory().buffer).slice(
        bin_start,
        bin_end,
      );
      // pc (#128 software MMU): a nonzero pt_base means the MMU kernel — the
      // user code must go through the per-access translate. Instrument the image
      // AT LOAD, right here, so EVERY execed binary (busybox, nix, any tool) runs
      // on the software MMU, not just a pre-instrumented init. The pass is
      // deterministic, so a fork child re-instruments the same range to the same
      // layout. Skip if the image is already instrumented (a test fixture the
      // harness pre-instrumented — isInstrumented checks the __mmu_start export).
      // NOMMU kernels pass pt_base 0 and this is a no-op (byte-identical boot).
      // pc (#128 MMU boot speed): on the software MMU, check the content-keyed
      // Module cache BEFORE the expensive instrument+compile (see exec_modules'
      // declaration for the design). NOMMU (pt_base 0) keeps its original
      // byte-identical path.
      let table_initial;
      try {
        if (Number(pt_base || 0) !== 0) {
          const key = exec_hash(bytes);
          const hit = exec_modules.get(key);
          if (hit) {
            exec_modules.delete(key);
            exec_modules.set(key, hit);
            port.postMessage({ method: "exec_module_hit", hash: key });
            user_executable = Promise.resolve(hit.module);
            table_initial = hit.table_initial;
          } else {
            if (!isInstrumented(bytes)) {
              bytes = softmmuInstrument(bytes, {
                checked: true,
                exportControls: true,
              });
            }
            table_initial = table_import_initial(bytes);
            user_executable = WebAssembly.compile(bytes);
            const ti = table_initial;
            user_executable.then(
              (m) => {
                if (!exec_modules.has(key) && exec_modules.size >= EXEC_MODULES_MAX) {
                  const oldest = exec_modules.keys().next().value;
                  if (oldest !== undefined) exec_modules.delete(oldest);
                }
                exec_modules.delete(key);
                exec_modules.set(key, { module: m, table_initial: ti });
                port.postMessage({
                  method: "exec_module_add",
                  hash: key,
                  module: m,
                  table_initial: ti,
                });
              },
              () => {}, // compile errors surface via the normal await path
            );
          }
        } else {
          user_executable = WebAssembly.compile(bytes);
          table_initial = table_import_initial(bytes);
        }
      } catch (e) {
        // #179: the host cannot run this image. Report it to start_thread instead
        // of throwing — a throw from here escapes into the kernel's own wasm
        // frames and only lands later, contextless, in raise_exception() ->
        // make_task_dead() -> panic("Aiee, killing interrupt handler!"). Leave NO
        // half-loaded image behind (the kernel will not set _TIF_RELOAD_PROGRAM,
        // but be explicit) and let the kernel kill just the execing task.
        console.error(
          `[user-exec ${runner_name}] rejecting exec image (${bytes.length} bytes): ${e}`,
        );
        // A WebAssembly.compile() may already be in flight (the throw can come
        // from the table probe that runs after it). Nobody will await it now, so
        // swallow its rejection or the runtime reports an unhandled rejection on
        // top of the real, already-logged cause.
        if (user_executable) user_executable.catch(() => {});
        user_executable = null;
        user_executable_params = null;
        user_executable_program = null;
        user_executable_imports = null;
        return 1;
      }
      user_executable_params = {
        data_start: data_start,
        table_start: table_start,
        // pc (#128 software MMU): this image's page-table root (0 = NOMMU /
        // uninstrumented). Applied to the instance's __mmu_pt_base global at
        // instantiation — per-instance, so context switches swap nothing.
        pt_base: Number(pt_base || 0),
        // pc (#139 Gate 0.2): size the user table from the binary's import
        // section (a table smaller than declared fails instantiate).
        table_initial: table_initial,
      };
      sdbg(
        `wasm_load_executable: bin=[0x${Number(bin_start).toString(16)}..0x${Number(bin_end).toString(16)}]` +
          ` (0x${(Number(bin_end) - Number(bin_start)).toString(16)} bytes)` +
          ` data_start=0x${Number(data_start).toString(16)} table_start=0x${Number(table_start).toString(16)}` +
          ` pt_base=0x${Number(pt_base || 0).toString(16)} table_initial=0x${Number(table_initial).toString(16)}`,
      );

      // We release our reference already, just to be sure. The promise chain will still have a reference until the
      // kernel exits back to userland, which will termintate the user executable with a Trap.
      user_executable_program = null;
      user_executable_imports = null;
      return 0; // #179: image loaded (see the doc comment above)
    },

    /// Handle user mode return (e.g. from syscall) that should not proceed normally. (Not called on normal returns.)
    wasm_user_mode_tail: (flow) => {
      if (flow == -1) {
        // Exec has been called and we should not return from the syscall. Collapse the call stack of the user
        // executable. When collapsed, run the new user executable that was already preloaded by wasm_load_executable().
        // This takes precedence of signal handlers or signal return - no reason to run any old user code!
        const kernel = vmlinux();
        if (kernel.wasm_collapse) {
          // #175: MMU-fork kernels export wasm_collapse(), which raises a GENUINE wasm trap
          // (unreachable). Unlike a host JS throw (below), a real trap is NOT catchable by user
          // wasm-EH catch/catch_all — so nix's fork child (execve wrapped in catch(...) under
          // -fwasm-exceptions) can no longer SWALLOW the exec collapse and scribble old code onto
          // the freshly-exec'd address space (the #175 SIGSEGV). reload_pending tells the run-loop
          // .catch this RuntimeError is the deliberate collapse. See probes: a trap stays
          // uncatchable across the __wasm_syscall_N and wasm_user_mode_tail JS import frames.
          reload_pending = true;
          kernel.wasm_collapse(); // never returns (traps)
          throw new Error("wasm_collapse() returned (it should trap)!");
        }
        // Legacy NOMMU path: no catch_all is ever live across exec (posix_spawn execs from a C
        // clone-thunk), so the catchable host JS throw propagates cleanly to the run-loop .catch.
        throw new Trap("reload_program");
      } else if (flow >= 1 && flow <= 3) {
        // First, handle any signal (possibly stacked). Then, handle any signal return (happens after stacked signals).
        // If exec() happens, we will slip out in the catch-else clause, ensuring the sigreturn does not proceed.
        if (flow & 1) {
          try {
            if (user_program().exports.__libc_handle_signal) {
              // Setup signal frame...
              user_imports().env.__stack_pointer.value = vmlinux().get_user_stack_pointer();
              required(
                user_program().exports.__set_tls_base,
                "__set_tls_base export",
              )(vmlinux().get_user_tls_base());

              required(
                user_program().exports.__libc_handle_signal,
                "__libc_handle_signal export",
              )();
              throw new Error(
                "Wasm function __libc_handle_signal() returned (it should never return)!",
              );
            } else {
              throw new Error("Wasm function __libc_handle_signal() not defined!");
            }
          } catch (error) {
            if (error instanceof Trap && error.kind == "signal_return") {
              // ...restore signal frame.
              user_imports().env.__stack_pointer.value = vmlinux().get_user_stack_pointer();
              required(
                user_program().exports.__set_tls_base,
                "__set_tls_base export",
              )(vmlinux().get_user_tls_base());
            } else {
              // Either a genuine error, or a Trap() from exec() (signal handlers are allowed to call exec()).
              throw error;
            }
          }
        }

        if (flow & 2) {
          throw new Trap("signal_return");
        }
      } else {
        throw new Error("wasm_syscall_tail called with unknown kind");
      }
    },

    // After this line follows host callbacks used by various drivers. In the future, we may make drivers more
    // modularized and allow them to allocate certain resources, like host callbacks, IRQ numbers, even syscalls...

    // Host callbacks by the Wasm-default clocksource.

    wasm_cpu_clock_get_monotonic: () => {
      // Convert this double in ms to u64 in us.
      // Modern browsers can on good days reach 5us accuracy, given that the platform supports it.
      // The `performance.timeOrigin +` anchoring is LOAD-BEARING, not decorative: the kernel's
      // read_persistent_clock64 (patches/kernel/0028) reads this import's ABSOLUTE value at boot
      // to initialize CLOCK_REALTIME (the guest's wall clock / "RTC"). A 0-based monotonic value
      // here would silently boot the guest at the 1970 epoch, which breaks TLS certificate
      // validation ("not yet valid") and with it Cachix substitution. The clocksource itself only
      // consumes deltas, which is why this doubled as the persistent clock with no new import.
      return BigInt(Math.round(1000 * (TIME_ORIGIN + performance.now()))) * 1000n;
    },

    // Host callbacks by the Wasm-default random number generator.
    wasm_random_get_bytes: (buffer, count) => {
      if (count > 0x10000) {
        return -1;
      }

      const data = new Uint8Array(count);
      crypto.getRandomValues(data);
      new Uint8Array(kernel_memory().buffer).set(data, buffer);

      return count;
    },

    // The guest console is N stock single-port virtio-console devices (issue #83),
    // serviced via the virtio_wasm transport host imports below — there are no
    // bespoke hvc console host callbacks anymore (the hvc_wasm backend is retired).

    // Wayland Phase 1 (1a/1b): the `virtio_wasm` transport's host imports. Every
    // call leads with the host device index `dev`. setup_queue hands us a vq's
    // split-vring byte offsets (nommu identity phys) so the device indexes
    // `memory.buffer` directly; notify is the guest->host kick. The device
    // services the queue synchronously here, then raise_interrupt(0, irq)
    // delivers the used-buffer interrupt. get_features/config_read/config_write/
    // reset back the transport's virtio_config_ops with real host state.
    wasm_virtio_setup_queue: (dev, q, desc, avail, used, num) => {
      const d = get_virtio_device(dev);
      if (d) d.setupQueue(q, desc, avail, used, num);
    },
    wasm_virtio_notify: (dev, q) => {
      const d = get_virtio_device(dev);
      if (d) d.onNotify(q);
    },
    wasm_virtio_get_features: (dev) => {
      const d = get_virtio_device(dev);
      return d ? d.getFeatures() : 0n;
    },
    wasm_virtio_config_read: (dev, off, buf, len) => {
      const d = get_virtio_device(dev);
      if (d) d.configRead(off, d.memView(buf, len));
    },
    wasm_virtio_config_write: (dev, off, buf, len) => {
      const d = get_virtio_device(dev);
      if (d) d.configWrite(off, d.memView(buf, len));
    },
    wasm_virtio_reset: (dev) => {
      const d = get_virtio_device(dev);
      if (d) d.reset();
    },
  };

  /// Callbacks from the main thread.
  const message_callbacks: { init: (message: WorkerInitMessage) => void } = {
    init: (message) => {
      variant = message.variant;
      arch_bits = variant.startsWith("wasm32_") ? 32 : 64;
      Ulong = arch_bits == 32 ? Number : BigInt;

      runner_name = message.runner_name;
      if (message.trace_syscalls) trace_enabled = true; // pc (#139): opt-in deep-debug syscall tracing (off by default)
      // pc (#128 MMU boot speed): compiled-Module cache seeded by the host at
      // worker creation (see exec_module_cache in kernel-host.js). A snapshot —
      // modules first compiled AFTER this worker was created aren't in it, which
      // is fine: exec falls back to instrument+compile and posts the result back
      // for future workers.
      if (message.exec_modules) exec_modules = new Map(message.exec_modules);
      memory = message.memory;
      locks = message.locks;
      switch_to_last_task = message.last_task; // Only defined for tasks and CPU 0 (init task).

      // Wayland Phase 1 (1b): attach the shared virtio queue-layout store.
      if (message.virtio_queues) {
        virtio_queues = new SharedQueues(message.virtio_queues);
      }
      // Task 2 (#43): squashfs image for the read-only virtio-blk device.
      // Absent on --no-nix boots; the 0-capacity device simply mounts empty.
      if (message.squashfs) {
        squashfsImage = new Uint8Array(message.squashfs);
      }
      // #177: RW state disk (SAB views — same buffer every worker + main).
      if (message.stateDisk) {
        stateDiskImage = new Uint8Array(message.stateDisk);
      }
      if (message.stateDiskDirty) {
        stateDiskDirty = new Uint8Array(message.stateDiskDirty);
      }

      if (message.user_executable) {
        // We are in a new runner that should duplicate the user executable. Happens when someone calls clone().
        // pc (new exec ABI): the binary lives as a byte range in the SHARED
        // kernel memory; compile it straight from there (no host Module cache).
        const rejected = host_callbacks.wasm_load_executable(
          message.user_executable.bin_start,
          message.user_executable.bin_end,
          message.user_executable.data_start,
          message.user_executable.table_start,
          message.user_executable.pt_base,
        );
        // #179: unreachable in practice — a clone re-loads the image the PARENT
        // already loaded successfully, and the pass is deterministic. There is no
        // kernel context here to reject into (this is a worker message, not the
        // execve syscall), so just say so loudly; the setup below then fails on the
        // absent module through the existing user_executable_error path.
        if (rejected) {
          console.error(
            `[user-exec ${runner_name}] clone re-load REJECTED the parent's image — ` +
              "this should be impossible (the parent loaded it and the pass is deterministic)",
          );
        }
        // pc (#130): a cloning parent's dynamic-linking snapshot — replayed
        // after the user instance is created (wasm_load_executable above just
        // reset it, so set it after).
        if (message.user_executable.dyn) dyn_replay = message.user_executable.dyn;
        // pc (#129 MMU fork): a fork child rewinds the captured fork() stack
        // at this ctl on first run instead of _start()ing.
        if (message.user_executable.fork_ctl) fork_rewind_ctl = message.user_executable.fork_ctl;
      }

      let import_object = {
        env: {
          // On wasm64 the callbacks take and return i64 words (see wasm64HostCallbacks).
          ...(arch_bits == 64 ? wasm64HostCallbacks(host_callbacks) : host_callbacks),
          memory: message.memory,
        },
      };

      // pc (#139 Gate 0.2): a C++ exception that escapes _start surfaces here
      // as a bare WebAssembly.Exception ("Exception" — zero diagnostic value).
      // Decode its payload: the thrown pointer sits right after libc++abi's
      // __cxa_exception header, whose exceptionType field is a type_info
      // whose name pointer is the mangled type name. Header layout isn't
      // worth hardcoding — scan the words just before the thrown object for
      // a pointer that dereferences like a type_info with a plausible
      // mangled-name string, and report what we find. Best-effort.
      const describe_cpp_exception = (error: unknown) => {
        try {
          const tag = user_executable_imports && user_executable_imports.env.__cpp_exception;
          if (!tag || !(error instanceof WebAssembly.Exception) || !error.is(tag)) return null;
          const ptr = Number(error.getArg(tag, 0));
          const dv = new DataView(kernel_memory().buffer);
          const u8 = new Uint8Array(kernel_memory().buffer);
          const cstr = (p: number, max = 256) => {
            if (p < 8 || p + max > u8.length) return null;
            let s = "";
            for (let i = 0; i < max && u8[p + i]; i++) s += String.fromCharCode(u8[p + i]);
            return s;
          };
          for (let back = 4; back <= 160; back += 4) {
            const ti = dv.getUint32(ptr - back, true);
            if (ti < 8 || ti + 8 > u8.length) continue;
            const name = cstr(dv.getUint32(ti + 4, true));
            if (name && /^(\d+\w|N\w|St\w|PK?\w)/.test(name) && name.length > 2) {
              // Most exception types derive std::exception: first object
              // field is the vptr, what() strings aren't reachable without
              // a vcall — the type name is the actionable part.
              return `uncaught C++ exception @${ptr}: type ${name}`;
            }
          }
          return `uncaught C++ exception @${ptr}: type unknown (header scan failed)`;
        } catch {
          return null;
        }
      };

      // This is a global error handler that is used when calling Wasm code.
      const wasm_error = (error: unknown) => {
        // pc (#196): worker.terminate() can land a V8 "termination exception"
        // on whichever promise chain happens to be in flight in THIS worker
        // right now: user_executable_chain's .catch(user_executable_error),
        // which funnels here, or the .catch(wasm_error) directly below
        // vmlinux_run. Traced all three .terminate() call sites in this repo:
        // kill_task()'s case 2/3 terminates a task only once it's confirmed
        // NOT running (task.running is false), but stop_secondary()
        // (kernel-host.js:490) terminates a secondary CPU's worker
        // UNCONDITIONALLY — including while it's parked mid-wasm inside
        // _start_secondary, i.e. exactly the direct vmlinux_run ->
        // .catch(wasm_error) chain below. That is the strongest in-engine
        // (non-test-harness) case that this path is reachable; the test
        // harness's own hard-kill teardown (runtime/demo/node/web-shims.mjs's
        // terminateAllWorkers(), which every smoke's s.kill() drives) is a
        // deliberate mid-wasm interrupt for fast test teardown, same effect.
        // None of the three postMessage a shutdown notice before calling
        // .terminate(). That's not the only channel available in principle —
        // this worker shares SharedArrayBuffers with the host (see `locks`),
        // so a host-written Atomics flag checked here IS feasible — but the
        // structural check below is simpler and sufficient, so that route
        // wasn't built.
        //
        // A termination exception is not a normal thrown value and has no
        // useful JS representation (V8's own embedder docs describe its
        // TryCatch handle as reading IsUndefined()); once TerminateExecution()
        // has fired, further V8 work done while "handling" it — reading a
        // property, describe_cpp_exception()'s WebAssembly.Exception probes,
        // console.error()'s internal stringification of the value — can abort
        // the isolate outright (SIGTRAP) instead of unwinding as an ordinary
        // JS exception. That is exactly nix-wasm#196: CI's gtk shard killed a
        // worker mid-wasm during teardown, this function touched the
        // exception, node exited 133 AFTER every smoke had already printed
        // PASS.
        //
        // So: check BEFORE touching `error` any further than this. `instanceof`
        // does call GetMethod(rhs, @@hasInstance) and, absent an override, walks
        // the LHS's prototype chain via [[GetPrototypeOf]] — trappable if `error`
        // were a Proxy. It's safe HERE specifically: the RHS operands below are
        // trusted intrinsics (`Error`, `WebAssembly.Exception`) with no custom
        // @@hasInstance, and a non-object `error` (the realistic shape of a
        // termination sentinel) short-circuits to `false` before
        // [[GetPrototypeOf]] is ever invoked — no property read, no user code.
        // `Trap` extends `Error`, and so do the WebAssembly spec's own error
        // types (RuntimeError/CompileError/LinkError); `WebAssembly.Exception`
        // (the wasm-EH tag-exception object describe_cpp_exception() decodes)
        // does not extend Error, so it is listed separately. Teardown is not a
        // bug: anything outside this allow-list is treated as the termination
        // exception (or some other value we don't understand) and left alone.
        if (!(error instanceof Error || error instanceof WebAssembly.Exception)) {
          // Constant string only — no interpolation, no property access on
          // `error` — so a genuine engine bug that throws some OTHER exotic
          // value here doesn't vanish silently.
          console.error("[user-exec] non-Error rejection swallowed (teardown?)");
          // Never resolve. wasm_error is used directly as a .catch() handler
          // (.catch(wasm_error).then(user_executable_chain) below) — a plain
          // `return` here makes THAT .catch() RESOLVE, which fires the
          // trailing .then(user_executable_chain) and starts a FRESH
          // user-executable setup/run inside an isolate that is already
          // terminating, instead of doing nothing. Pre-patch, wasm_error()
          // always threw, so that .then() could never be reached on the
          // error path; swallowing the exception must preserve that — it has
          // to also STOP the chain, not just avoid re-reporting it. A promise
          // that never settles does exactly that (and produces no unhandled
          // rejection either), and V8 keeps re-terminating this worker
          // regardless of what we return.
          return new Promise(() => {});
        }

        // console.error, not log(): log() drains into boot.js's onLog sink,
        // which defaults to a no-op — the page console is what the headless
        // harness (debug.mjs) actually captures.
        const cpp = describe_cpp_exception(error);
        if (cpp) console.error("[user-exec] " + cpp);
        console.error(
          "[user-exec] Wasm crash: " + error.toString() + (error.stack ? "\n" + error.stack : ""),
        );
        log("Wasm crash: " + error.toString());
        console.error(error);

        if (vmlinux_exports) {
          vmlinux().raise_exception();
          throw new Error("raise_exception() returned");
        } else {
          // Only log stack if vmlinux is not up already - it will dump stacks itself.
          log(error.stack);
          throw error;
        }
      };

      const vmlinux_setup = () => {
        // Instantiate a vmlinux Wasm Module. This will implicitly run __wasm_init_memory, which will effectively:
        // * Copy all passive data segments into their (static) position.
        // * Clear BSS (in its static position).
        // * Drop all passive data segments.
        // An in-memory atomic flag ensures this only happens the first time vmlinux is instantiated on the main memory.
        return WebAssembly.instantiate(message.vmlinux, import_object).then((instance) => {
          vmlinux_exports = bindVmlinuxExports(instance.exports);
        });
      };

      const vmlinux_run = () => {
        if (message.runner_type == "primary_cpu") {
          // Notify the main thread about init task so that it knows where it resides in memory.
          port.postMessage({
            method: "start_primary",
            init_task: vmlinux().init_task.value,
          });

          // Setup the boot command line. We have the luxury to be able to write to it directly. The maximum length is
          // not set here but is set by COMMAND_LINE_SIZE (defaults to 512 bytes).
          const cmdline = message.boot_cmdline + "\0";
          const cmdline_buffer = Number(vmlinux().boot_command_line.value);
          new Uint8Array(kernel_memory().buffer).set(text_encoder.encode(cmdline), cmdline_buffer);

          // Grow the memory to fit initrd and copy it.
          //
          // All typed arrays and views on memory.buffer become invalid by growing and need to be re-created. grow()
          // will return the old size, which becomes our base address for initrd.
          // (The host hands CPU 0 its initrd; it only drops its own copy afterwards.)
          if (!message.initrd) throw new Error("primary_cpu init message has no initrd");
          if (arch_bits == 64) {
            const initrd_start =
              kernel_memory().grow(BigInt(((message.initrd.byteLength + 0xffff) / 0x10000) | 0)) *
              0x10000n;
            const initrd_end = initrd_start + BigInt(message.initrd.byteLength);
            new Uint8Array(kernel_memory().buffer).set(
              new Uint8Array(message.initrd),
              Number(initrd_start),
            );
            new DataView(kernel_memory().buffer).setBigUint64(
              Number(vmlinux().initrd_start.value),
              initrd_start,
              true,
            );
            new DataView(kernel_memory().buffer).setBigUint64(
              Number(vmlinux().initrd_end.value),
              initrd_end,
              true,
            );
          } else {
            const initrd_start =
              kernel_memory().grow(((message.initrd.byteLength + 0xffff) / 0x10000) | 0) * 0x10000;
            const initrd_end = initrd_start + message.initrd.byteLength;
            new Uint8Array(kernel_memory().buffer).set(
              new Uint8Array(message.initrd),
              initrd_start,
            );
            new DataView(kernel_memory().buffer).setUint32(
              Number(vmlinux().initrd_start.value),
              initrd_start,
              true,
            );
            new DataView(kernel_memory().buffer).setUint32(
              Number(vmlinux().initrd_end.value),
              initrd_end,
              true,
            );
          }

          // This will boot the maching on the primary CPU. Later on, it will boot secondaries...
          //
          // _start sets up the Wasm global __stack_pointer to init_stack and calls start_kernel(). Note that this will
          // grow the memory and thus all views on memory.buffer become invalid.
          vmlinux()._start();

          // _start() will never return, unless it fails to allocate all memoy it wants to.
          throw new Error("_start did not even succeed in allocating 16 pages of RAM, aborting...");
        } else if (message.runner_type == "secondary_cpu") {
          // start_secondary() will never return. It can be killed by terminate() on this Worker.
          // The host starts every secondary CPU with its idle task (start_secondary).
          vmlinux()._start_secondary(Ulong(required(message.idle_task, "secondary_cpu idle_task")));

          throw new Error("start_secondary returned");
        } else if (message.runner_type == "task") {
          // A fresh task, possibly serialized on CPU 0 before secondaries are brought up.
          should_call_clone_callback = vmlinux().ret_from_fork(
            Ulong(message.prev_task),
            Ulong(message.new_task),
          );

          // Two cases exist when we reach here:
          // 1. The kthread that spawned init retuned.
          // The code will already have been loaded, just execute it.
          //
          // 2. Someone called clone.
          // We should call the clone callback on the user executable, which has already been loaded.
          //
          // Notably, we don't end up here after exec() syscalls. Instead, the user instance is reloaded directly.
          return;
        } else {
          throw new Error("Unknown runner_type: " + message.runner_type);
        }
      };

      const user_executable_setup = () => {
        const stack_pointer = vmlinux().get_user_stack_pointer();
        const tls_base = vmlinux().get_user_tls_base();

        user_executable_imports = {
          env: {
            memory: kernel_memory(),
            __memory_base: new WebAssembly.Global(
              { value: `i${arch_bits}`, mutable: false },
              Ulong(user_params().data_start),
            ),
            __stack_pointer: new WebAssembly.Global(
              { value: `i${arch_bits}`, mutable: true },
              stack_pointer,
            ),
            // Sized per-binary from the import section (pc, #139 Gate 0.2) —
            // a table smaller than the binary's declared initial fails
            // instantiate. 4096 remains the floor for safety.
            __indirect_function_table: new WebAssembly.Table({
              initial: Math.max(4096, user_params().table_initial || 0),
              element: "anyfunc",
            }),
            __table_base: new WebAssembly.Global(
              { value: `i${arch_bits}`, mutable: false },
              Ulong(user_params().table_start),
            ),
            __table_base32: new WebAssembly.Global(
              { value: "i32", mutable: false },
              Number(user_params().table_start),
            ),

            // To be correct, we should save AND restore these globals between the user instance and vmlinux instance:
            // __stack_pointer <-> __user_stack_pointer
            // __tls_base <-> __user_tls_base
            // The kernel interacts with them in the following ways:
            // * Diagnostics (reading them and displaying them in informational messages).
            // * ret_from_fork: writes stack and tls. We have to deal with it, but not here, as this is not a syscall!
            // * syscall exec: tls should be kept even if the process image is replaced (probably has no real use case).
            // * syscall clone: stack and tls should be transfered to the new instance, unless overridden.
            // * signal handlers: also not a syscall - vmlinux calls the host, perhaps during syscall return!
            // The kernel never modifies neither of them for the task that makes a syscall.
            //
            // To make syscalls faster (allowing them to not go through a slow JavaScript wrapper), we skip transferring
            // them back to the user instance. They always have to be transferred to vmlinux at syscall sites, as a
            // signal being handled in its return path would need to save (and restore) them on its signal stack.
            __wasm_syscall_0: syscall_logged(vmlinux().wasm_syscall_0),
            __wasm_syscall_1: syscall_logged(vmlinux().wasm_syscall_1),
            __wasm_syscall_2: syscall_logged(vmlinux().wasm_syscall_2),
            __wasm_syscall_3: syscall_logged(vmlinux().wasm_syscall_3),
            // pc: futex_time64 (nr=422) split-arity shim — see patch 0015.
            // glib's g_futex_simple calls __NR_futex_time64 with 4 args
            // (uaddr, op, val, utime) via __wasm_syscall_4.  The kernel's
            // wasm_syscall_4 dispatch does a 4-arg call_indirect but
            // sys_call_table[422] = sys_futex which is 6-arg → type mismatch
            // trap.  Intercept here: when nr=422 forward to wasm_syscall_6
            // with two extra zero args (uaddr2=0, val3=0), which FUTEX_WAIT/
            // WAKE ignore.  nix.wasm's musl pthread uses __wasm_syscall_6 for
            // nr=422 directly, so it never hits this path.
            __wasm_syscall_4: syscall_logged((sp, tp, nr, a0, a1, a2, a3) => {
              // nr is a Number (wasm32) or BigInt (wasm64); compare both
              if (nr == 422) {
                return vmlinux().wasm_syscall_6(sp, tp, nr, a0, a1, a2, a3, 0, 0);
              }
              return vmlinux().wasm_syscall_4(sp, tp, nr, a0, a1, a2, a3);
            }),
            __wasm_syscall_5: syscall_logged(vmlinux().wasm_syscall_5),
            __wasm_syscall_6: syscall_logged(vmlinux().wasm_syscall_6),

            __wasm_abort: () => {
              debugger;
              throw WebAssembly.RuntimeError("abort");
            },

            // pc (#129 MMU fork): the asyncify fork seam (musl patch 0010's
            // _Fork -> capture_stack). Only fork-built binaries import it;
            // providing it unconditionally is harmless (wasm wires only the
            // imports a module asks for). One fn per worker, late-binding the
            // instance; ctlPtr is recorded per call for the run loop's rewind.
            capture_stack: (capture_stack ??= makeCaptureStack(
              () => user_program().instance,
              () => fork_result,
            )).importFn,

            // pc additions (#139 Gate 0.1 — C++ programs in-guest):
            // * __cpp_exception — wasm-ld links guest programs with -shared
            //   (dylink), which IMPORTS the C++ wasm-EH exception tag instead
            //   of defining it. Provide one per task worker; throw/catch
            //   within a program instance share tag identity. (Exceptions
            //   never cross instances, so per-worker identity is enough.)
            // * logAPIs — debug-logging hook referenced by some objects from
            //   the linux-wasm musl hacks; harmless no-op.
            __cpp_exception: new WebAssembly.Tag({ parameters: [`i${arch_bits}`] }),
            logAPIs: () => {},
            // pc additions (#139 Gate 0.2 — clang/lld-sized programs):
            // * __dlsym_time64 — musl's dlsym(3) time64 redirector; only
            //   meaningful under a dynamic linker. A weak undefined that
            //   wasm-ld -shared turns into an import. NULL = "not found",
            //   which is the correct static-link answer.
            // * __cxa_thread_atexit_impl — glibc-style hook libc++abi
            //   prefers for thread_local destructors (weak undefined →
            //   import, same mechanism). Stub returns 0 ("registered"):
            //   thread_local dtors don't run at THREAD exit; process-exit
            //   cleanup is unaffected. Fine for Gate 0.2 (--version runs);
            //   revisit if in-guest tools start leaking per-thread state.
            __dlsym_time64: () => 0,
            __cxa_thread_atexit_impl: () => 0,

            // pc (#126 Track C / #130): the dlopen/dlsym host surface (ENGINE_ABI
            // 8). The guest musl's wasm dlopen port drives these:
            //   1. it reads the whole .so file into its own memory (the guest FS
            //      just works — 9P/squashfs/initramfs alike),
            //   2. __wasm_dl_probe parses the image's dylink.0 requirements so
            //      the guest can malloc the module's data region itself (the
            //      guest allocator owns the arena),
            //   3. __wasm_dlopen instantiates the side module at that memoryBase
            //      against this process's Memory + shared table (runtime/
            //      dylink.js — GOT resolution, elem-slot dlsym, fpcast rule).
            // dlopen(NULL) is __wasm_dlopen(0,0,0,flags) → handle 1 (the main
            // program); dlsym handle 0 = RTLD_DEFAULT (global scope).
            // Every pointer these imports receive is a USER VIRTUAL address.
            // On NOMMU that IS the linear-memory offset; under the software MMU
            // it is not, and reading it raw fetches unrelated bytes (the
            // widget-factory "Could not find signal handler" failure: dlsym's
            // name read; dltest's "not a wasm dylink module": dlopen's image
            // read). All user reads/writes below therefore go through the
            // host-side soft uaccess walk (mmu-uaccess.js) keyed on THIS
            // worker's own_pt_base (0 on NOMMU → identity, byte-identical to
            // the raw path). A UserFault (non-present page — the host cannot
            // demand-fault, see mmu-uaccess.js) is logged loudly and turned
            // into the surface's clean failure code, never a wrong read.
            __wasm_dl_probe: (bufPtr, bufLen, outPtr) => {
              try {
                const b = readUser(
                  kernel_memory().buffer,
                  own_pt_base,
                  Number(bufPtr),
                  Number(bufLen),
                );
                const r = ensure_dyn_loader().probe(b);
                if (typeof r === "number") return r;
                const out = new Uint8Array(12);
                const odv = new DataView(out.buffer);
                odv.setUint32(0, r.memSize, true);
                odv.setUint32(4, r.memAlign, true); // log2, as in dylink.0
                odv.setUint32(8, r.tableSize, true);
                writeUser(kernel_memory().buffer, own_pt_base, Number(outPtr), out);
                return 0;
              } catch (e) {
                if (!(e instanceof UserFault)) throw e;
                console.error(`[dl ${runner_name}] __wasm_dl_probe: ${e.message}`);
                return -14; // -EFAULT
              }
            },
            __wasm_dlopen: (bufPtr, bufLen, memoryBase, flags) => {
              if (Number(bufPtr) === 0) return 1; // dlopen(NULL) → the main program
              try {
                const b = readUser(
                  kernel_memory().buffer,
                  own_pt_base,
                  Number(bufPtr),
                  Number(bufLen),
                );
                // musl RTLD_GLOBAL = 0x100; default (RTLD_LOCAL) modules don't
                // serve symbols to later loads or RTLD_DEFAULT searches.
                return ensure_dyn_loader().load(b, Number(memoryBase), {
                  name: `dlopen@${Number(bufPtr)}`,
                  global: (Number(flags) & 0x100) !== 0,
                });
              } catch (e) {
                if (!(e instanceof UserFault)) throw e;
                console.error(`[dl ${runner_name}] __wasm_dlopen: ${e.message}`);
                return -14; // -EFAULT
              }
            },
            __wasm_dlsym: (handle, namePtr) => {
              try {
                return ensure_dyn_loader().dlsym(
                  Number(handle),
                  readUserCString(kernel_memory().buffer, own_pt_base, Number(namePtr)),
                );
              } catch (e) {
                if (!(e instanceof UserFault)) throw e;
                console.error(`[dl ${runner_name}] __wasm_dlsym: ${e.message}`);
                return 0; // symbol lookup fails cleanly (dlerror), cause is logged
              }
            },

            // pc (#126 Track C / #130): runtime libffi. The in-tree
            // wasm32-raw-ffi.c backend enumerates call signatures at BUILD time
            // (a fixed trampoline table, bounded K=24/M=2, no structs/varargs);
            // a call whose signature falls outside that table lands here. We
            // generate + cache a wasm trampoline module for the EXACT signature
            // (runtime/ffi-codegen.js — the same runtime-instantiation primitive
            // dlopen uses) and invoke it. The signature is a byte descriptor at
            // sigPtr: [nparams, retcode, p0code, …] where a code is 0=void
            // (ret only), 1=i32, 2=i64, 3=f32, 4=f64. argPtr/retPtr are the
            // 8-byte-slotted arg buffer + result slot the C backend prepared.
            // Canonical-thunk targets (fpcast'd modules) get the (i64×128)->i64
            // ABI; the loader decides from which module owns table[funcIndex].
            __wasm_ffi_call: (funcIndex, argPtr, retPtr, sigPtr, sigLen) => {
              try {
                // sigPtr is a user VA too. Gather it through host soft-uaccess;
                // the generated trampoline then translates argPtr/retPtr itself
                // through the checked pass and this process's pt_base.
                const len = Number(sigLen) >>> 0;
                // The descriptor starts with two bytes and has a one-byte
                // parameter count, so 257 is its absolute representable max.
                // Reject nonsense before readUser can allocate from it.
                if (len < 2 || len > 257) return 1;
                const sig = readUser(kernel_memory().buffer, own_pt_base, Number(sigPtr), len);
                const CODES: (WasmValType | null)[] = [null, "i32", "i64", "f32", "f64"];
                const np = sig[0];
                if (sig.length !== 2 + np || sig[1] >= CODES.length) return 1;
                const ret = CODES[sig[1]];
                const params: WasmValType[] = [];
                for (let i = 0; i < np; i++) {
                  const p = CODES[sig[2 + i]];
                  if (!p) return 1;
                  params.push(p);
                }
                const canonical = ensure_dyn_loader().isCanonicalSlot(Number(funcIndex));
                ensure_ffi().call(
                  { params, result: ret },
                  canonical,
                  Number(funcIndex),
                  Number(argPtr),
                  Number(retPtr),
                );
                return 0;
              } catch (e) {
                if (!(e instanceof UserFault)) throw e;
                console.error(`[ffi ${runner_name}] __wasm_ffi_call: ${e.message}`);
                return 1;
              }
            },

            // __lsan_disable / __lsan_enable / __lsan_ignore_object — glib's
            // LeakSanitizer hooks, declared weak-undefined and called behind a
            // `&sym != NULL` guard (glib/glib-private.h). wasm-ld -shared turns a
            // weak-undefined FUNCTION into BOTH a `GOT.func.<sym>` address import
            // (resolved to 0 below → the guard is false) AND a callable
            // `env.<sym>` function import that must exist for the module to
            // instantiate even though the guard means it's never actually called.
            // Provide no-op stubs so instantiation succeeds; the NULL GOT address
            // keeps the lsan path disabled, which is the correct answer with no
            // LeakSanitizer linked. (__lsan_disable surfaced with M3b GTK: the
            // 14.6MB libgtk references the full disable/enable bracket pair, not
            // just glib's enable/ignore_object — same weak-undef mechanism.)
            __lsan_disable: () => {},
            __lsan_enable: () => {},
            __lsan_ignore_object: () => {},
          },

          // GOT.func / GOT.mem — wasm-ld emits a `GOT.func.<sym>` (or
          // `GOT.mem.<sym>`) mutable-global import whenever a -shared (dylink)
          // module takes the *address* of a WEAK-UNDEFINED function (or data)
          // symbol: code under a dynamic linker expects the loader to patch the
          // global with the symbol's resolved table-index / data-address. A
          // genuinely-absent weak symbol has address 0 (NULL) — exactly what the
          // referencing C code's `&sym != NULL` guard tests for. We don't have a
          // dynamic linker; the static-link answer is NULL. So resolve every
          // GOT.func/GOT.mem import to a fresh i{arch_bits} global of 0.
          //
          // First triggered by glib (M3a): glib's slice allocator references
          // `__lsan_enable`/`__lsan_ignore_object` as weak-undefined (its
          // LeakSanitizer integration), gated behind `sym != NULL`. With no
          // LeakSanitizer linked the addresses are NULL → the guard is false →
          // the lsan path is skipped, which is correct. Shared across the whole
          // glib/GTK stack (and any future weak-undefined-address consumer);
          // mirrors the env.* weak-undefined-function stubs above.
          // Filled from the module's own import list once it is compiled (below).
          "GOT.func": {},
          "GOT.mem": {},
        };

        // Instantiate a user Wasm Module. This will implicitly run __wasm_init_memory, which will effectively:
        // * Initialize the TLS pointer (to a data_start-relocated static area, for the first thread).
        // * Copy all passive data segments into their (data_start-relocated) position.
        // * Clear BSS (data_start-relocated).
        // * Drop all passive data segments (except the TLS region, which is saved, but unused in the musl case).
        // An atomic flag ensures this only happens for the first thread to be started (using instantiate).
        //
        // The TLS pointer will be initialized in the following way ways:
        // * kthread-returns-to-init: __user_tls_base would be 0 as it's zero-initialized on the kthreads switch_stack.
        //   (We are ignoring it.) __wasm_init_memory() would initialize it to the static area as described above.
        //
        // * exec: __user_tls_base should have been the value of the process calling exec (during the syscall). However,
        //   we would want to restore it as part of initializing the runtime, which is exactly what __wasm_init_memory()
        //   does. This also means that whatever value the task calling exec() supplied for tls is ignored.
        //
        // * clone: clone explicitly passes its tls pointer to the kernel as part of the syscall. Unless the tls pointer
        //   has been overridden with CLONE_SETTLS, it will be copied from the old task to the new one. This is mostly
        //   useful when CLONE_VFORK is used, in which case the new task can borrow the TLS until it calls exec or exit.
        // The import object carries a WebAssembly.Tag the lib's Imports type omits (see UserEnv).
        const woken = required(user_executable, "user executable module").then((user_module) => {
          const imports = user_imports();
          for (const imp of WebAssembly.Module.imports(user_module)) {
            if (imp.kind !== "global") continue;
            const table =
              imp.module === "GOT.func"
                ? imports["GOT.func"]
                : imp.module === "GOT.mem"
                  ? imports["GOT.mem"]
                  : null;
            if (table)
              table[imp.name] = new WebAssembly.Global(
                { value: `i${arch_bits}`, mutable: true },
                Ulong(0),
              );
          }
          return WebAssembly.instantiate(
            user_module,
            imports as Record<string, EnvImports> as WebAssembly.Imports,
          );
        });

        return woken.then((instance) => {
          const exports = bindUserExports(instance.exports);
          // pc (#128 software MMU): a softmmu-instrumented image exports the
          // mutable __mmu_pt_base global its inlined translate reads — point
          // it at this task's page-table root BEFORE any of the module's own
          // code (start, relocs) runs. Per-task instances each carry their own
          // root, so context switches swap nothing. The pass also STRIPS the
          // wasm start section (__wasm_init_memory would run during
          // instantiate, before pt_base could be set, and place data through a
          // zero table) and re-exports it as __mmu_start — run it now, after
          // pt_base and before relocs.
          if (exports.__mmu_pt_base && user_params().pt_base) {
            exports.__mmu_pt_base.value = user_params().pt_base;
            // pc (#128/#129): remember OUR immutable root so serialize_me can
            // restore it after a context switch clobbers the instance global
            // with a foreign pgd (see own_pt_base's declaration).
            own_pt_base = user_params().pt_base;
          }
          if (exports.__mmu_start) {
            exports.__mmu_start();
          }
          // wasm-ld only emits __wasm_apply_data_relocs when the module actually has
          // data relocations to apply. A program that references no relocatable data
          // (e.g. `int main(void){return 0;}` — no libc objects pulled, no embedded
          // pointers) has none, so the export is absent. Calling it unconditionally
          // would throw and kill the process at startup. Guard it exactly like the
          // __wasm_call_ctors call below (an optional dylink-module startup export).
          //
          // pc (worker #7, xchat-irc-setup spawn-corruption fix): apply data relocs
          // ONLY for a fresh exec, never for a clone child. Unlike
          // WebAssembly.instantiate()'s implicit __wasm_init_memory (atomic-flag-
          // gated, so a CLONE_VM child sharing the parent's data_start correctly
          // finds the flag already set and skips re-copying data segments /
          // re-clearing bss — see the doc comment on `let woken = …` above), this
          // explicit call used to be UNCONDITIONAL — it re-ran for every
          // instantiation, exec OR clone. __wasm_apply_data_relocs blindly rewrites
          // every relocatable (pointer-valued) global in linear memory to its
          // LINK-TIME computed value — it has no notion of "was this already
          // relocated" or "did runtime code subsequently mutate this slot on
          // purpose". For a FRESH EXEC (should_call_clone_callback == false) that is
          // correct and necessary — a new program image's own pointer-valued globals
          // must be relocated to ITS instance's __memory_base. But a clone child
          // (should_call_clone_callback == true — a CLONE_VM/CLONE_VFORK
          // clone-with-fn child, a pthread, or an MMU fork child; see
          // __ret_from_fork, which returns 1 exactly for tasks created WITHOUT a
          // kernel-thread fn) shares (or COWs) the PARENT's data_start/memory
          // verbatim: the relocations there are already applied and may have been
          // legitimately mutated by the running program since. Re-running them
          // stomped that live state back to link-time defaults — e.g. Xvfb's
          // AddExtension() writes ProcVector[135] = ProcXkbDispatch over its
          // dix/tables.c static initializer ProcBadRequest, and the xkbcomp
          // posix_spawn reverted it, breaking XkbUseExtension for every X client.
          // Reduced repro + regression guard: userspace/spawn-canary-test.c round 6
          // (init-canary: 65536/65536 function-pointer entries reverted per spawn
          // before this gate; spawn-canary-smoke.mjs gates it in CI). The gate is
          // generic — it keys ONLY on the kernel's clone-vs-exec signal, never on
          // which program is running. Note the flag is read here BEFORE
          // user_executable_run consumes+resets it, and a clone child that later
          // execs re-instantiates through user_executable_chain with the flag
          // already false, so the fresh image still gets its relocs.
          sdbg(
            `__wasm_apply_data_relocs check: present=${!!exports.__wasm_apply_data_relocs} ` +
              `should_call_clone_callback(=clone child, NOT a fresh exec)=${should_call_clone_callback} ` +
              `${should_call_clone_callback ? "SKIPPING (shared/COW parent memory already relocated)" : "applying"} ` +
              `data_start=0x${Number(user_params().data_start).toString(16)} ` +
              `bin=[0x${user_executable_range ? Number(user_executable_range.bin_start).toString(16) : "?"}..` +
              `0x${user_executable_range ? Number(user_executable_range.bin_end).toString(16) : "?"}]`,
          );
          if (exports.__wasm_apply_data_relocs && !should_call_clone_callback) {
            exports.__wasm_apply_data_relocs();
          }
          if (should_call_clone_callback) {
            // Note: __wasm_init_tls cannot be used as it would also re-initilize the _Thread_local variables' data. But
            // on a clone(), it is none of our business to do that. It's up to the libc to do that as part of pthreads.
            // Indeed, for example on a clone with CLONE_VFORK, the right thing to do may be to borrow the parent's TLS.
            // Unfortunately, LLVM does not export __tls_base directly on dynamic libraries, so we go through a wrapper.
            required(exports.__set_tls_base, "__set_tls_base export")(tls_base);
          }
          const program: UserProgram = { instance, exports };
          user_executable_program = program;

          // pc (#130): a cloning parent had dlopen'd side modules / handed out
          // dynamic table slots — replay them into this child NOW, before any
          // user code runs, so every function-pointer value in the (shared)
          // memory resolves identically here (Track 0 §4 step 3). Relocs and
          // ctors are skipped by the replay path — the shared memory already
          // holds the parent's initialized data.
          if (dyn_replay) {
            const snap = dyn_replay;
            dyn_replay = null;
            ensure_dyn_loader().replay(snap);
          }
          return program;
        });
      };

      // pc (#129 MMU fork): drive a user entry export, orchestrating forks.
      // An entry export returns ONLY when a fork() unwound it (asyncify parks
      // the instance mid-unwind); anything else is the legacy "should never
      // return" error. On an unwind: finish it, drive the kernel clone
      // (wasm_fork_current — the generic COW mm dup; the child task spawns
      // lazily with fork_ctl and rewinds in ITS worker), then REWIND this
      // (parent) instance so capture_stack returns the child pid, re-entering
      // through the SAME export. Loops so nested forks just work.
      const run_user_entry = (program: UserProgram, enter: () => void, label: string) => {
        for (;;) {
          enter();
          if (!isPendingUnwind(program.instance)) {
            throw new Error("Wasm function " + label + " returned (it should never return)!");
          }
          stopUnwind(program.instance);
          const ctl = required(capture_stack, "capture_stack").ctlPtr; // set by user_executable_setup()
          assertUnwindWithinBounds(kernel_memory().buffer, own_pt_base, ctl);
          // The true fork-time user SP/TLS — fork bypasses syscall entry (the
          // unwind returned out of the entry export), so the kernel's pt_regs
          // still hold the LAST syscall's stale values; wasm_fork_current
          // stamps these before kernel_clone so the child resumes correctly.
          const sp = user_imports().env.__stack_pointer.value;
          const tls = program.exports.__get_tls_base ? program.exports.__get_tls_base() : 0;
          const fork_current = required(vmlinux().wasm_fork_current, "wasm_fork_current export");
          const pid = fork_current(Ulong(sp), Ulong(tls), Ulong(ctl));
          fork_result = Number(pid); // -errno on failure; musl __syscall_ret handles it
          startRewind(program.instance, ctl);
          // loop: re-enter the same export; asyncify fast-forwards to the
          // fork() call site, where capture_stack (REWINDING) returns the pid.
        }
      };

      const user_executable_run = (program: UserProgram) => {
        if (fork_rewind_ctl) {
          // pc (#129 MMU fork): this task IS a fork child. Its memory image is
          // the parent's via the kernel's COW page tables (same shared arena,
          // own pt_base — applied at instantiation), including the captured
          // fork() stack at the ctl. Rewind it: fork() returns 0 here. SP/TLS
          // were stamped by wasm_fork_current and already restored by the
          // standard setup (get_user_stack_pointer / __set_tls_base via the
          // clone-callback path — ret_from_fork returns 1 for fork children
          // too, which is why this check PRECEDES the clone-callback branch).
          // NOTE: re-entry is via _start — a fork from inside a clone-with-fn
          // child (__libc_clone_callback) is NOT supported (the captured image
          // would not match _start's frame); posix_spawn children exec
          // immediately, so that path has no fork.
          const ctl = fork_rewind_ctl;
          fork_rewind_ctl = 0; // consume-once: a later exec must _start fresh
          should_call_clone_callback = false;
          fork_result = 0;
          startRewind(program.instance, ctl);
          run_user_entry(
            program,
            () => required(program.exports._start, "_start export")(),
            "_start (fork rewind)",
          );
        } else if (should_call_clone_callback) {
          // We have to reset this state, because if the clone callback calls exec, we have to run _start() instead!
          should_call_clone_callback = false;

          if (program.exports.__libc_clone_callback) {
            run_user_entry(
              program,
              () =>
                required(program.exports.__libc_clone_callback, "__libc_clone_callback export")(),
              "__libc_clone_callback()",
            );
          } else {
            throw new Error("Wasm function __libc_clone_callback() not defined!");
          }
        } else {
          if (program.exports._start) {
            // Ideally libc would do this instead of the usual __init_array stuff (e.g. override __libc_start_init in
            // musl). However, a reference to __wasm_call_ctors becomes a GOT import in -fPIC code, perhaps rightfully
            // so with the current implementation and use case on LLVM. Anyway, we do it here, slightly early on...
            //
            // pc (#166, MMU flip): the ctors run BEFORE _start -> __libc_start_main -> __init_tp installs the real
            // thread pointer, so __musl_tp is still 0 here. Any TLS-touching ctor (libc++ iostream init ->
            // __uselocale -> __pthread_self()->locale, or plain `errno` at offsetof(struct pthread, errno_val)
            // == 0x1c) then dereferences a null struct pthread — masked on NOMMU (page 0 is readable linear
            // memory), a SIGSEGV under CONFIG_MMU that took down every exec'd binary in startup. Seed a valid
            // main-thread pointer first (musl __set_thread_area.c __wasm_early_tp_init, when present);
            // __init_tp later installs the real main pthread. Guarded so an older guest libc without the export
            // just keeps the pre-fix behaviour (fine on NOMMU) — but LOUD on the MMU, see #179 below.
            if (program.exports.__wasm_early_tp_init) {
              program.exports.__wasm_early_tp_init();
            } else if (user_params().pt_base) {
              // pc (#179): on the software MMU the seed is NOT optional — without
              // it the first TLS-touching ctor stores through a null `struct
              // pthread` (libc++ ios_base::Init -> errno at VA 0x1c) and the
              // process SIGSEGVs before _start. The permissive guard above exists
              // for older NOMMU libcs, so it silently swallowed the 57MB clang's
              // missing export (toolchain/guest-clang.nix drops --export-all, and
              // its hand-written export list had drifted) and #179 read as
              // "clang fails under the softmmu translate". Say so out loud
              // instead: a startup crash in the very next ctor is now labelled.
              // Diagnostic only — behaviour is unchanged, so no ENGINE_ABI bump.
              console.error(
                "[user-exec] MMU guest image lacks __wasm_early_tp_init: its ctors will " +
                  "run with a NULL thread pointer and any TLS/errno touch will SIGSEGV " +
                  "before _start. Relink it with toolchain/wasm-host-exports.nix " +
                  "(nix-wasm#179).",
              );
            }
            if (program.exports.__wasm_call_ctors) {
              program.exports.__wasm_call_ctors();
            }

            // TLS: somewhat incorrectly contains 0 instead of the TP before exec(). Since we will anyway not care about
            // its value (__wasm_apply_data_relocs() called would have overwritten it in this case) it does not matter.
            run_user_entry(
              program,
              () => required(program.exports._start, "_start export")(),
              "_start()",
            );
          } else {
            throw new Error("Wasm function _start() not defined!");
          }
        }
      };

      const user_executable_error = (error: unknown): Promise<void> | void => {
        if (reload_pending) {
          // #175: the deliberate exec stack-collapse arrived as an UNCATCHABLE wasm trap
          // (RuntimeError from the kernel's wasm_collapse()). Consume the flag and run the new
          // user code already loaded by wasm_load_executable(). (MMU-fork kernels; NOMMU uses the
          // catchable "reload_program" Trap below.) A trap re-thrown from the signal-delivery
          // try/catch — exec() from inside a signal handler — also lands here with this flag set.
          reload_pending = false;
          return user_executable_chain();
        }
        if (error instanceof Trap) {
          if (error.kind == "reload_program") {
            // Someone called exec and the currently executing code should stop. We should run the new user code already
            // loaded by wasm_load_executable().
            return user_executable_chain();
          } else if (error.kind == "panic") {
            // This has already been handled - just swallow it. This Worker will be done - but kept for later debugging.
          } else {
            throw new Error("Unexpected Wasm host Trap " + error.kind);
          }
        } else {
          wasm_error(error);
        }
      };

      const user_executable_chain = (): Promise<void> => {
        // user_executable_error() may deal with an exec() trap and recursively call run_chain() again.
        return user_executable_setup().then(user_executable_run).catch(user_executable_error);
      };

      // All tasks start in the kernel, some return to userland, where they should never return. If they return, we
      // handle this as an error and wait. Our life ends when the kernel kills us by terminating the whole Worker. Oh,
      // and exex() can trap us, in which case we have to circle back to loading new user code and executing it agian.
      vmlinux_setup().then(vmlinux_run).catch(wasm_error).then(user_executable_chain);
    },
    // Wayland Phase 4f: there is intentionally NO `wayland_in` handler here. ALL
    // server→client events — replies, xdg_surface.configure, pointer/keyboard,
    // frame callbacks, the keymap fd — are injected DIRECTLY by the main thread
    // (kernel-host wayland_push_in → host WlDevice over the shared queue SAB),
    // which wakes the parked idle CPU by replicating raise_interrupt() on
    // raised_irqs[0]. The worker only services OUT (it writes each SEND's
    // synchronous ack); IN is the host's. This unifies the two old paths (the
    // synchronous SAB reply + the async wayland_in postMessage) onto one async
    // route, fixing both the cursor-not-tracking bug (4e) and the lost steady-state
    // frame callbacks (4f). The worker forwards VQ_IN refills via wayland_in_refill.
  };

  self.onmessage = (message_event: { data: WorkerInitMessage }) => {
    const data = message_event.data;
    message_callbacks[data.method](data);
  };

  self.onmessageerror = (error) => {
    throw error;
  };
})(console);
