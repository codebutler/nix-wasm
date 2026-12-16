// oxlint-disable -- vendored upstream linux-wasm host runtime (adapted from linux.js/linux-worker.js); exempt from our lint rules, like pc's vendor/ tree
// SPDX-License-Identifier: GPL-2.0-only
//
// Adapted from linux-wasm's runtime/linux.js (Joel Severin, GPL-2.0) — the
// main-thread orchestrator that creates the shared memory and spawns a Web
// Worker per CPU/task. pc additions (ticket #74) are marked "pc:": the 9P
// filesystem rides the stock virtio-9p transport (issue #10) — `ninep_server`
// is serviced by the main-thread virtio-9p host devices — and workers are
// module-type so they can import the 9P glue. (pc also took the upstream
// positional args into a single options object — `on_module_cached` (#141) made
// it 9, which was unwieldy.) See SOURCE.md.
//
// pc: module workers are spawned via createModuleWorker (a Blob shim under
// coi-serviceworker) so they actually load on GitHub Pages — Chromium otherwise
// blocks the top-level module-worker script served through the SW's
// reconstructed COEP response (net::ERR_BLOCKED_BY_RESPONSE → opaque ErrorEvent).
import { createModuleWorker } from "./make-worker.ts";
import type { RuntimeWorker } from "./worker-port.ts";
// Wayland (idle wake): the main thread injects unsolicited server→client events
// into the guest's virtio_wl IN vring itself (the worker is parked in
// arch_cpu_idle's wait64 and can't service a postMessage). It reuses the worker's
// device model over the shared queue-layout SAB so vring + avail-cursor state stay
// consistent across the two writers. See wayland_push_in below + kernel patch 0014.
import { SharedQueues, virtioWasmIrq } from "./virtio/shared-queues.ts";
import { WlDevice } from "./virtio/wl-device.ts";
import { NetDevice } from "./virtio/net-device.ts";
import { NinePVirtioDevice } from "./virtio/ninep-device.ts";
import {
  ConsoleVirtioDevice,
  CONSOLE_BASE,
  CONSOLE_CONFIG_IRQ_BASE,
} from "./virtio/console-device.ts";
import { VsockVirtioDevice } from "./virtio/vsock-device.ts";
import { SndVirtioDevice } from "./virtio/snd-device.ts";
import { createStateDiskBacking, packDirtySectors } from "./virtio/blk-disk.ts";
import type { NinePServer } from "./virtio/ninep-device.ts";
import type { DynamicLoader } from "./dylink.ts";
import type { WlFd } from "./virtio/wl-device.ts";

// ---------------------------------------------------------------------------
// The host <-> kernel-worker protocol. kernel-worker.ts posts WorkerMessage
// values (discriminated by `method`) and receives one InitMessage.
// ---------------------------------------------------------------------------

/** Lock words a task's worker waits on, plus the SAB view they live in. */
export interface TaskLocks {
  serialize: number;
  /** One Int32 per lock word above (sized from the words alone, before this is added). */
  _memory: Int32Array;
}
export type LockName = "serialize";

/** A user binary's byte range in SHARED kernel memory (pc's new exec ABI). */
export interface UserExecutable {
  bin_start: number;
  bin_end: number;
  data_start: number;
  table_start: number;
  /** pc (#128): the new task's page-table root (its mm's pgd). */
  pt_base: number;
  /** pc (#129 MMU fork): the asyncify fork control-buffer pointer (nonzero only for a fork child). */
  fork_ctl: number;
  /** pc (#130): the parent's dynamic-linking state, replayed by the child worker. */
  dyn: ReturnType<DynamicLoader["snapshot"]> | null;
}

/** One compiled user executable in the cross-worker Module cache (#128). */
export interface ExecModuleEntry {
  module: WebAssembly.Module;
  table_initial: number;
}

export interface CpuRunnerOptions {
  runner_type: "primary_cpu" | "secondary_cpu";
  idle_task: number | undefined;
  boot_cmdline?: string;
  initrd?: ArrayBuffer | null;
}
export interface TaskRunnerOptions {
  runner_type: "task";
  prev_task: number;
  new_task: number;
  user_executable: UserExecutable | null;
}
export type RunnerOptions = CpuRunnerOptions | TaskRunnerOptions;

/** The one message the host posts to each worker. */
export type InitMessage = RunnerOptions & {
  method: "init";
  variant: string;
  vmlinux: WebAssembly.Module;
  memory: WebAssembly.Memory;
  locks: TaskLocks;
  last_task: Uint32Array;
  runner_name: string;
  virtio_queues: SharedArrayBuffer;
  squashfs: SharedArrayBuffer | null;
  stateDisk: SharedArrayBuffer;
  stateDiskDirty: SharedArrayBuffer;
  /** The compiled-Module cache's entries (content hash, entry). */
  exec_modules: [string, ExecModuleEntry][];
};

/** A shm fd (its place in shared memory) or a guest pipe, as a worker posts it. */
export interface WaylandFdView {
  pipe?: number;
  byteOffset?: number;
  length?: number;
}

/** Messages a worker posts to the host, keyed by `method`. */
export interface WorkerMessageMap {
  blk_dirty: { dev: number };
  wayland_irq_addr: { addr: number };
  /** init_task is an i64 global's value on wasm64, so it may be a BigInt. */
  start_primary: { init_task: number | bigint };
  start_secondary: { cpu: number; idle_task: number };
  stop_secondary: { cpu: number };
  create_and_run_task: {
    prev_task: number;
    new_task: number;
    name: string;
    user_executable: UserExecutable | null;
  };
  exec_module_add: { hash: string; module: WebAssembly.Module; table_initial: number };
  exec_module_hit: { hash: string };
  release_task: { dead_task: number };
  serialize_tasks: { prev_task: number; next_task: number };
  /** Not transferred (a copy), so any ArrayBufferLike; the host only views it. */
  wayland_out: { dev: number; clientId: number; buffer: ArrayBufferLike; fds?: WaylandFdView[] };
  wayland_in_refill: { dev: number };
  virtio9p_notify: { dev: number; q: number };
  virtioconsole_notify: { dev: number; q: number };
  virtiovsock_notify: { dev: number; q: number };
  virtiosnd_notify: { dev: number; q: number };
  net_out: { dev: number; frame: ArrayBuffer };
  wayland_close: { dev: number; clientId: number };
  wayland_pipe_data: { dev: number; pipe: number; buffer: ArrayBuffer };
  wayland_guest_pipe: { dev: number; pipe: number; open: boolean };
  wayland_pipe_close: { dev: number; pipe: number };
  log: { message: string };
  fatal: { detail: string };
}
export type WorkerMessageMethod = keyof WorkerMessageMap;
export type WorkerMessageOf<M extends WorkerMessageMethod> = { method: M } & WorkerMessageMap[M];
export type WorkerMessage = { [M in WorkerMessageMethod]: WorkerMessageOf<M> }[WorkerMessageMethod];
type WorkerMessageHandlers = {
  [M in WorkerMessageMethod]: (message: WorkerMessageOf<M>, worker: RuntimeWorker) => void;
};

/** The worker→main Greenfield bridge (Wayland Phase 4f); every hook is optional here. */
export interface WaylandHostBridge {
  sendOut?: (clientId: number, buffer: Uint8Array, fds: WlFd[]) => void | Promise<void>;
  onClose?: (clientId: number) => void | Promise<void>;
  onPipeData?: (pipe: number, bytes: Uint8Array) => void | Promise<void>;
  onPipeClose?: (pipe: number) => void | Promise<void>;
}

export interface LinuxOptions {
  worker_url: string | URL;
  variant: string;
  vmlinux: WebAssembly.Module;
  boot_cmdline: string;
  initrd: ArrayBuffer | null;
  log: (text: string) => void;
  ninep_server?: NinePServer;
  /** codebutler/pc#2562: dedicated 9P server for dev 16 ("linuxroot", RW cache=none). */
  ninep_root_server?: NinePServer;
  /** Optional explicit cid passed to ninep_root_server.handle() (defaults to 3). */
  ninep_root_cid?: number;
  /** codebutler/pc#2562: dedicated 9P server for dev 17 ("nixstore", RO cache=loose). */
  ninep_nixstore_server?: NinePServer;
  /** Optional explicit cid passed to ninep_nixstore_server.handle() (defaults to 4). */
  ninep_nixstore_cid?: number;
  console_sink?: (idx: number, bytes: Uint8Array) => void;
  vsock?: { onReady?: (device: VsockVirtioDevice) => void };
  snd?: { onReady?: (device: SndVirtioDevice) => void };
  virtio_queues: SharedArrayBuffer;
  squashfs?: ArrayBuffer | null;
  stateDisk?: { image: ArrayBuffer | SharedArrayBuffer | Uint8Array; onDirty?: () => void };
  wayland?: WaylandHostBridge;
  /** Accepted for caller compatibility but a no-op: the exec ABI compiles
   *  user binaries from shared memory per exec, so there is no host-side
   *  module cache whose completion this would signal. */
  on_module_cached?: () => void;
}

/** `e.stack` when there is one, else `e` itself (for log lines). */
const errorText = (e: unknown): unknown =>
  e && typeof e === "object" && "stack" in e && e.stack ? e.stack : e;

/** One running worker: a CPU's boot+idle task or a task. */
interface Runner {
  worker: RuntimeWorker;
  locks: TaskLocks;
  last_task: Uint32Array;
  running: boolean;
  kill: boolean;
}

/// Create a Linux machine and run it.
// The guest console is N stock SINGLE-PORT virtio-console devices (issue #83):
// `console_sink(idx, bytes)` receives each console's output (idx = hvc index),
// and the returned `console_input(idx, data)` feeds input to that console
// (`console_resize(idx, cols, rows)` propagates a terminal winsize change to the
// guest tty via the device's config-change interrupt — see the device header).
export const linux = async ({
  worker_url,
  variant,
  vmlinux,
  boot_cmdline,
  initrd,
  log,
  // Issue #10: the 9P server (createNinePServer) the main-thread virtio-9p
  // devices service. The server is transport-agnostic (bytes-in/bytes-out via
  // handle(frame, cid)); the per-connection cid keeps each mount's state
  // isolated. Absent → no virtio-9p host servicing.
  ninep_server,
  // codebutler/pc#2562: dedicated 9P servers for linuxroot (dev 16, IRQ 32)
  // and nixstore (dev 17, IRQ 33). May be direct MessagePort adapters or
  // NinePServer instances; fall back to ninep_server when omitted.
  ninep_root_server,
  ninep_root_cid,
  ninep_nixstore_server,
  ninep_nixstore_cid,
  // Issue #83: per-console sink for the single-port virtio-console devices' guest
  // output. Each console's main-thread ConsoleVirtioDevice drains its transmitq
  // and calls this as (idx, bytes) — idx = hvc/vtermno index, bytes = Uint8Array.
  // This is the guest's SOLE console path (the bespoke hvc_wasm backend is
  // retired). Absent → guest console output is dropped and no input is delivered.
  console_sink,
  // Issue #10 option 3: optional host hook for the virtio-vsock /Ctl bridge.
  // `onReady(device)` is called once with the main-thread VsockVirtioDevice so a
  // caller (the future pc /Ctl consumer) can `device.listen(port, conn => …)`.
  // Absent → the vsock device still exists (config/features answered) but no
  // host listener is registered, so guest connect attempts are RST'd.
  vsock,
  // Issue #145: optional host hook for the virtio-snd PCM sink. `onReady(device)`
  // is called once with the main-thread SndVirtioDevice so a caller (pc's
  // AudioWorklet sink, the node smoke's recorder) can `device.setSink({ onPcm,
  // onParams, onStart, onStop, bufferedBytes })`. Absent → the snd device still
  // exists (the guest probes a working sound card) but the PCM frames are
  // dropped on the floor.
  snd,
  // Wayland Phase 1 (1b): cross-worker virtio queue-layout store (SAB).
  virtio_queues,
  // #43: read-only base-system squashfs image (ArrayBuffer) served as /dev/vdX
  // over virtio-blk. The BlkDevice is built lazily in WHICHEVER task worker
  // first services the virtio-blk vring (not necessarily the boot worker), so —
  // exactly like the 9P ring and the virtio queue-layout store — the image must
  // be a SharedArrayBuffer handed to EVERY worker, not a per-worker copy. We
  // copy the caller's ArrayBuffer into a SAB once here. Undefined on --no-nix.
  squashfs,
  // #177: RW state disk for the installed system (/dev/vdb, VW_DEV_BLK_STATE=1).
  // `{ image: ArrayBuffer|SharedArrayBuffer|Uint8Array, onDirty?: () => void }`.
  // Image is copied into a SAB (+ dirty-bitmap SAB) and shared with every worker;
  // `saveDisk()` packs dirty sectors as CBHD. Absent → no state device capacity.
  stateDisk,
  // Wayland Phase 4f: optional host hook for the worker→main Greenfield bridge.
  // `sendOut(clientId, buffer, fds)` is called FIRE-AND-FORGET when a guest
  // VFD_SEND posts wayland bytes out of the worker; the host feeds them into the
  // main-thread compositor and the response returns asynchronously over the IN
  // queue via wayland_push_in (no SAB reply channel).
  wayland,
}: LinuxOptions) => {
  const arch_bits = variant.startsWith("wasm32_") ? 32 : 64;
  const Ulong = arch_bits == 32 ? Number : BigInt;

  // #43: copy the squashfs ArrayBuffer into a SharedArrayBuffer ONCE so every
  // task worker (any of which may end up servicing the virtio-blk vring) sees
  // the same read-only image — the per-worker JS heaps are otherwise isolated.
  // Undefined on a --no-nix boot → no blk image (the device mounts empty).
  let squashfs_sab: SharedArrayBuffer | null = null;
  if (squashfs && squashfs.byteLength) {
    squashfs_sab = new SharedArrayBuffer(squashfs.byteLength);
    new Uint8Array(squashfs_sab).set(new Uint8Array(squashfs));
    squashfs = null; // copied into the SAB; allow gc of the caller's buffer
  }

  // #177: RW state disk — full image SAB + dirty-sector bitmap SAB. Writes from
  // any worker mark bits; saveDisk() on this thread packs CBHD without a
  // worker round-trip (the image bytes live in shared memory).
  //
  // The kernel ALWAYS registers VW_DEV_BLK_STATE, so every worker must see the
  // SAME backing bytes (same squashfs rule). When the caller omits stateDisk
  // (CI harness / busybox smokes), we still allocate a tiny shared stub so
  // multi-worker virtio kicks cannot diverge. Bootstrap treats stub-sized
  // disks as "no install" (legacy overlay). hasStateDisk/saveDisk stay false
  // for stubs — only a caller-provided image is persistable.
  let state_sab: SharedArrayBuffer | null = null;
  let state_dirty_sab: SharedArrayBuffer | null = null;
  let state_persistable = false;
  let state_on_dirty: (() => void) | null = null;
  {
    const backing = createStateDiskBacking(stateDisk?.image);
    state_sab = backing.imageBuffer;
    state_dirty_sab = backing.dirtyBuffer;
    state_persistable = backing.persistable;
    state_on_dirty =
      state_persistable && typeof stateDisk?.onDirty === "function" ? stateDisk.onDirty : null;
  }

  /// Dict of online CPUs.
  const cpus: Map<number, Runner> = new Map();

  /// pc (#128 MMU boot speed): canonical content-keyed cache of compiled
  /// user-executable Modules (hash -> {module, table_initial}). Under the
  /// software MMU every exec must softmmu-instrument + compile the binary
  /// (seconds each), and a shell-heavy boot spawns the same busybox dozens of
  /// times, each in a fresh worker — so the boot took minutes with zero reuse.
  /// WebAssembly.Module clones share compiled code, so each new worker gets a
  /// snapshot of this Map in its init message (kernel-worker.js exec_modules)
  /// and posts back modules it compiles (exec_module_add) and hits
  /// (exec_module_hit). Capped LRU so one-shot configure probes can't evict
  /// hot toolchain binaries (busybox, bash, clang, wasm-ld) or grow it
  /// unboundedly.
  const exec_module_cache: Map<string, ExecModuleEntry> = new Map();
  const EXEC_MODULE_CACHE_MAX = 64;

  /// Dict of tasks.
  const tasks: Map<number, Runner> = new Map();
  // A task the protocol names must have a runner; the old object lookup crashed
  // on a missing one too, so say which.
  const task_runner = (task: number): Runner => {
    const runner = tasks.get(task);
    if (!runner) throw new Error("[Main]: no runner for task " + task);
    return runner;
  };

  /// pc (new exec ABI): the host-side compiled-Module cache (keyed by an opaque
  /// per-inode token) is GONE. binfmt_wasm now places the user binary as a byte
  /// range in the SHARED kernel memory; each task worker compiles it directly
  /// from that range (see kernel-worker.js wasm_load_executable). exec reloads
  /// and clone()'d workers both read the same shared range, so there is nothing
  /// to cache or marshal across workers here.

  const text_encoder = new TextEncoder();

  const lock_notify = (locks: TaskLocks, lock: LockName, count?: number) => {
    Atomics.store(locks._memory, locks[lock], 1);
    Atomics.notify(locks._memory, locks[lock], count || 1);
  };

  // Wayland (idle wake): host-side virtio_wl IN-injector. An unsolicited
  // server→client event (cursor motion, frame callback) arriving while the guest
  // is FULLY IDLE can't be delivered through the worker — its Worker is parked in
  // arch_cpu_idle()'s memory.atomic.wait64 and never runs JS to service a
  // postMessage (the 2c/4e finding). So the MAIN thread injects directly: a
  // host-side WlDevice over the SAME cross-worker queue-layout SAB (so the IN
  // vring + its avail cursor stay consistent with the worker's instance) whose
  // raiseInterrupt replicates the kernel's raise_interrupt() on shared memory —
  // OR the irq bit into raised_irqs[0] + memory.atomic.notify on it, waking the
  // parked wait64. The worker publishes raised_irqs[0]'s address post-boot
  // (wayland_irq_addr); patch 0014 exports wasm_raised_irqs_ptr() for it.
  //
  // Concurrency: the worker only touches the IN vring when IT has replies to push
  // (during a guest SEND), and the compositor routes events to the SAB reply path
  // (not push_in) while a SEND is in flight — so host and worker are not concurrent
  // IN-vring writers in practice. An idle guest's wake is the LAST step here, after
  // the vring write, so the guest can't kick before the buffer is published.
  const VW_DEV_WL = 0;
  const VIRTIO_WASM_IRQ_BASE = 8; // matches drivers/virtio/virtio_wasm.c + kernel-worker
  const hostWlQueues = new SharedQueues(virtio_queues);
  let wlRaisedIrqsAddr: number | null = null; // byte offset of raised_irqs[0].counter (8-byte aligned)
  let hostWlDevice: WlDevice | null = null;
  const raiseHostWlIrq = (_cpu: number, irq: number) => {
    if (wlRaisedIrqsAddr == null) return;
    // Re-view each time: memory.grow() detaches the prior ArrayBuffer.
    // raised_irqs[0].counter is an atomic64_t (64 bits: IRQs 0..63, little-endian).
    // OR into the low word for irq < 32 or high word (word + 1) for irq 32..63,
    // and always notify the base address (word) where arch_cpu_idle's wait64 parks.
    const i32 = new Int32Array(memory.buffer);
    const word = wlRaisedIrqsAddr >>> 2;
    if (irq < 32) {
      Atomics.or(i32, word, 1 << irq);
    } else {
      Atomics.or(i32, word + 1, 1 << (irq - 32));
    }
    Atomics.notify(i32, word, 1);
  };
  const hostWl = () => {
    if (!hostWlDevice && wlRaisedIrqsAddr != null) {
      hostWlDevice = new WlDevice({
        dev: VW_DEV_WL,
        irq: VIRTIO_WASM_IRQ_BASE + VW_DEV_WL,
        memory,
        raiseInterrupt: raiseHostWlIrq,
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues,
        log,
      });
    }
    return hostWlDevice;
  };

  // virtio-net (guest networking): a MAIN-thread NetDevice mirrors the worker's,
  // driving the RX queue (host→guest). It reuses the wl idle-wake machinery —
  // the same raised_irqs[0] address (wlRaisedIrqsAddr, armed by wayland_irq_addr)
  // and raiseHostWlIrq — so writing an inbound frame to the RX vring wakes a
  // parked idle CPU directly, without postMessaging a worker that can't run JS.
  // It shares hostWlQueues (the cross-worker queue-layout SAB) so the RX vring +
  // its avail cursor stay consistent with the worker's instance. dev=2, irq=10.
  const VW_DEV_NET = 2;
  let hostNetDevice: NetDevice | null = null;
  const hostNet = () => {
    if (!hostNetDevice && wlRaisedIrqsAddr != null) {
      hostNetDevice = new NetDevice({
        dev: VW_DEV_NET,
        irq: VIRTIO_WASM_IRQ_BASE + VW_DEV_NET,
        memory,
        raiseInterrupt: raiseHostWlIrq, // same idle-wake OR/notify path as wl
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues,
        log,
        mac: Uint8Array.of(0x52, 0x54, 0x00, 0xcb, 0x00, 0x02),
      });
    }
    return hostNetDevice;
  };

  // Issue #10 + codebutler/pc#2562: virtio-9p — MAIN-thread devices that
  // service the 9P "requests" vqs. dev/cid MUST match kernel-worker's VW_DEV_9P
  // + kernel patches 0018 & 0031:
  //   4 = yoreroot  (IRQ 12, cid 1) -> ninep_server
  //   5 = nixcache  (IRQ 13, cid 2) -> ninep_server
  //  16 = linuxroot (IRQ 32, cid 3) -> ninep_root_server ?? ninep_server
  //  17 = nixstore  (IRQ 33, cid 4) -> ninep_nixstore_server ?? ninep_server
  const VW_DEV_9P = [
    { dev: 4, tag: "yoreroot", cid: 1 },
    { dev: 5, tag: "nixcache", cid: 2 },
    { dev: 16, tag: "linuxroot", cid: ninep_root_cid ?? 3 },
    { dev: 17, tag: "nixstore", cid: ninep_nixstore_cid ?? 4 },
  ];
  const hostNinePByDev = new Map(VW_DEV_9P.map((d) => [d.dev, d]));
  const hostNinePDevices: Map<number, NinePVirtioDevice> = new Map();
  const hostNineP = (dev: number) => {
    const id = dev >>> 0;
    const spec = hostNinePByDev.get(id);
    const server =
      id === 16
        ? (ninep_root_server ?? ninep_server)
        : id === 17
          ? (ninep_nixstore_server ?? ninep_server)
          : ninep_server;
    if (!spec || !server || wlRaisedIrqsAddr == null) return null;
    let d = hostNinePDevices.get(id);
    if (!d) {
      d = new NinePVirtioDevice({
        dev: id,
        irq: virtioWasmIrq(id),
        memory,
        raiseInterrupt: raiseHostWlIrq, // same idle-wake OR/notify path as wl/net
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues, // shared queue-layout SAB (consistent vring state)
        log,
        tag: spec.tag,
        cid: spec.cid,
        server,
      });
      hostNinePDevices.set(id, d);
    }
    return d;
  };

  // Issue #83: N SINGLE-PORT virtio-console devices — each a MAIN-thread device
  // that drains its console's transmitq (output) to console_sink(idx, bytes) and
  // delivers host input on its receiveq. The guest's vq kick lands on a task
  // worker (which forwards it here as virtioconsole_notify with the device index);
  // the sink + input buffer are main-thread-bound, so the host services the vrings
  // here and raises the completion IRQ via the SAME raised_irqs self-wake
  // virtio-wl/net/9P/vsock use (raiseHostWlIrq). Each console device's host index
  // is CONSOLE_BASE + idx (matching kernel-worker + kernel patch 0019); the
  // console (hvc/vtermno) index is idx. Built lazily per console once the self-wake
  // addr is published (and only if a console_sink was provided).
  const hostConsoleDevices: Map<number, ConsoleVirtioDevice> = new Map();
  const hostConsole = (idx: number) => {
    if (!console_sink || wlRaisedIrqsAddr == null) return null;
    let d = hostConsoleDevices.get(idx);
    if (!d) {
      const dev = CONSOLE_BASE + idx;
      d = new ConsoleVirtioDevice({
        dev,
        irq: VIRTIO_WASM_IRQ_BASE + dev,
        memory,
        raiseInterrupt: raiseHostWlIrq, // same idle-wake OR/notify path as wl/net/9P
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues, // shared queue-layout SAB (consistent vring state)
        log,
        sink: (bytes) => console_sink(idx, bytes),
        // Dedicated config-change irq for this console (resize). Distinct from the
        // used-buffer irq above; raised by setSize() via the same self-wake path.
        configIrq: CONSOLE_CONFIG_IRQ_BASE + idx,
      });
      hostConsoleDevices.set(idx, d);
    }
    return d;
  };

  // Issue #10 option 3: virtio-vsock — a MAIN-thread device that runs the vsock
  // protocol (handshake / RW / credit / shutdown) and exposes the host socket
  // API for the /Ctl bridge. The guest's vq kick lands on a task worker (which
  // forwards it here as virtiovsock_notify); the worker can't run the async
  // socket callbacks. The completion/host→guest IRQ uses the SAME raised_irqs
  // self-wake virtio-wl/net/9p use (raiseHostWlIrq). dev MUST match
  // kernel-worker's VW_DEV_VSOCK + kernel patch 0020: index 7.
  const VW_DEV_VSOCK = 7;
  let hostVsockDevice: VsockVirtioDevice | null = null;
  let vsockReadyFired = false;
  const hostVsock = () => {
    if (wlRaisedIrqsAddr == null) return null;
    if (!hostVsockDevice) {
      hostVsockDevice = new VsockVirtioDevice({
        dev: VW_DEV_VSOCK,
        irq: VIRTIO_WASM_IRQ_BASE + VW_DEV_VSOCK,
        memory,
        raiseInterrupt: raiseHostWlIrq, // same idle-wake OR/notify path as wl/net/9p
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues, // shared queue-layout SAB (consistent vring state)
        log,
      });
      // Hand the device to the caller (pc /Ctl consumer) so it can listen().
      if (!vsockReadyFired && vsock && typeof vsock.onReady === "function") {
        vsockReadyFired = true;
        try {
          vsock.onReady(hostVsockDevice);
        } catch (e) {
          log("[vsock] onReady threw: " + errorText(e));
        }
      }
    }
    return hostVsockDevice;
  };

  // Issue #145: virtio-snd — a MAIN-thread device that parses the control/tx
  // traffic and feeds the host PCM sink (pc's AudioWorklet; the node smoke's
  // recorder). The guest's vq kick lands on a task worker (which forwards it
  // here as virtiosnd_notify); the worker can't run the sink. The completion
  // IRQ uses the SAME raised_irqs self-wake wl/net/9p/vsock use. dev MUST match
  // kernel-worker's VW_DEV_SND + kernel patch 0027: index 6.
  const VW_DEV_SND = 6;
  let hostSndDevice: SndVirtioDevice | null = null;
  let sndReadyFired = false;
  const hostSnd = () => {
    if (wlRaisedIrqsAddr == null) return null;
    if (!hostSndDevice) {
      hostSndDevice = new SndVirtioDevice({
        dev: VW_DEV_SND,
        irq: VIRTIO_WASM_IRQ_BASE + VW_DEV_SND,
        memory,
        raiseInterrupt: raiseHostWlIrq, // same idle-wake OR/notify path as wl/net/9p
        onlineCpus: [0], // maxcpus=1
        sharedQueues: hostWlQueues, // shared queue-layout SAB (consistent vring state)
        log,
      });
      // Hand the device to the caller (the pc audio sink) so it can setSink().
      if (!sndReadyFired && snd && typeof snd.onReady === "function") {
        sndReadyFired = true;
        try {
          snd.onReady(hostSndDevice);
        } catch (e) {
          log("[snd] onReady threw: " + errorText(e));
        }
      }
    }
    return hostSndDevice;
  };

  // handle.net.readable: guest-egress ethernet frames. The worker posts each TX
  // frame as { method: "net_out", frame } and we enqueue it here.
  let netController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let netLinkUp = false;
  const netReadable = new ReadableStream<Uint8Array>({
    start: (c) => {
      netController = c;
    },
  });
  // handle.net.writable: inbound ethernet frames. Each write is delivered to the
  // guest via the main-thread NetDevice's RX vring (pushRx).
  const netWritable = new WritableStream<Uint8Array | ArrayBuffer>({
    write: (frame) => {
      hostNet()?.pushRx(frame instanceof Uint8Array ? frame : new Uint8Array(frame));
    },
  });

  /// Callbacks from Web Workers (each one representing one task).
  const message_callbacks: WorkerMessageHandlers = {
    // #177: a state-disk T_OUT dirtied sectors — notify the host (autosave debounce).
    blk_dirty: () => {
      state_on_dirty?.();
    },
    // Wayland (idle wake): the worker hands us raised_irqs[0]'s address once,
    // post-boot, so raiseHostWlIrq can wake the parked idle CPU directly.
    wayland_irq_addr: (message) => {
      wlRaisedIrqsAddr = message.addr >>> 0;
      log(`[wayland] host idle-wake armed: raised_irqs[0] @0x${wlRaisedIrqsAddr.toString(16)}`);
    },
    start_primary: (message) => {
      // CPU 0 has init_task which sits in static storage. After booting it becomes CPU 0's idle task. The runner will
      // in this special case tell us where it is so that we can register it.
      log("Starting cpu 0 with init_task " + message.init_task);
      // Number(): on wasm64 init_task is a BigInt; every other task id is a Number.
      const cpu0 = cpus.get(0);
      if (!cpu0) throw new Error("start_primary arrived but CPU 0 has no runner");
      tasks.set(Number(message.init_task), cpu0);
    },

    start_secondary: (message) => {
      if (message.cpu <= 0) {
        throw new Error("Trying to start secondary cpu with ID <= 0");
      }

      log("Starting cpu " + message.cpu + " (" + message.idle_task + ")");
      make_cpu(message.cpu, message.idle_task);
    },

    stop_secondary: (message) => {
      if (message.cpu <= 0) {
        // If you arrive here, you probably got panic():ed with a broken stack.
        // confirm() exists only in a browser window; elsewhere this stops.
        const ask = (globalThis as { confirm?: (message: string) => boolean }).confirm;
        if (
          !ask ||
          !ask(
            "Trying to stop secondary cpu with ID 0.\n\n" +
              "You probably got panic():ed with a broken stack. Continue?\n\n" +
              " (Say ok if you know what you are doing and want to catch the panic, otherwise cancel.)",
          )
        ) {
          throw new Error("Trying to stop secondary cpu with ID 0");
        }
      }

      const runner = cpus.get(message.cpu);
      if (runner) {
        log("[Main]: Stopping CPU " + message.cpu);
        runner.worker.terminate();
        cpus.delete(message.cpu);
      } else {
        log(
          "[Main]: Tried to stop CPU " +
            message.cpu +
            " but it was already stopped (broken system)!",
        );
      }
    },

    create_and_run_task: (message) => {
      // wasm_create_and_run_task immediately parks prev_task in serialize_me(),
      // just like wasm_serialize_tasks. Mark prev_task non-running before
      // starting new_task (and reap it if release_task already flagged kill) so
      // an exiting task that switches directly to a newly created task does not
      // stay stuck with running=true and leak its Worker forever.
      const prev_runner = tasks.get(message.prev_task);
      if (prev_runner) {
        prev_runner.running = false;
      }
      // ret_from_fork will make sure the task switch finishes.
      make_task(message.prev_task, message.new_task, message.name, message.user_executable);
      if (prev_runner?.kill) {
        kill_task(message.prev_task);
      }
    },

    // pc (#128 MMU boot speed): a worker compiled a (softmmu-instrumented)
    // user executable this cache didn't have — store it (MRU) for future workers.
    exec_module_add: (message) => {
      if (exec_module_cache.has(message.hash)) {
        const existing = exec_module_cache.get(message.hash)!;
        exec_module_cache.delete(message.hash);
        exec_module_cache.set(message.hash, existing);
        return;
      }
      if (exec_module_cache.size >= EXEC_MODULE_CACHE_MAX) {
        const oldest = exec_module_cache.keys().next().value;
        if (oldest !== undefined) exec_module_cache.delete(oldest);
      }
      exec_module_cache.set(message.hash, {
        module: message.module,
        table_initial: message.table_initial,
      });
    },

    exec_module_hit: (message) => {
      const existing = exec_module_cache.get(message.hash);
      if (existing) {
        exec_module_cache.delete(message.hash);
        exec_module_cache.set(message.hash, existing);
      }
    },

    release_task: (message) => {
      kill_task(message.dead_task);
    },

    serialize_tasks: (message) => {
      // next_task was previously suspended, wake it up.

      // Tell the next task where we switched from, so that it can finish the task switch.
      const next_runner = task_runner(message.next_task);
      next_runner.last_task[0] = message.prev_task;

      const prev_runner = task_runner(message.prev_task);
      prev_runner.running = false;
      next_runner.running = true;

      // Release the above write of last_task and wake up the task.
      lock_notify(next_runner.locks, "serialize");

      // In case the task was dying, we're now done. prev_task will wait in serialize_me() but never be scheduled again.
      if (prev_runner.kill) {
        kill_task(message.prev_task);
      }
    },

    // Wayland Phase 4f: a guest VFD_SEND's wayland bytes posted out of a task
    // worker, FIRE-AND-FORGET (the worker does not block — it already wrote the
    // SEND's synchronous OUT ack). Re-view the shm fds over the SHARED memory and
    // hand them to the host bridge → main-thread Greenfield. Greenfield's
    // server→client response comes back asynchronously over the IN queue via
    // wayland_push_in (host-side WlDevice + self-wake), NOT as a reply here.
    wayland_out: (message, _worker) => {
      const clientId = message.clientId >>> 0;
      const fds = (message.fds || []).map((f) =>
        f.pipe !== undefined
          ? { pipe: f.pipe >>> 0 }
          : new Uint8Array(memory.buffer, f.byteOffset, f.length),
      );
      if (wayland && typeof wayland.sendOut === "function") {
        Promise.resolve(wayland.sendOut(clientId, new Uint8Array(message.buffer), fds)).catch((e) =>
          log("[wayland] sendOut rejected: " + (e && e.stack ? e.stack : e)),
        );
      } else {
        // No external compositor bridge (the node smoke harness): serve the SEND
        // with the in-process WlServer registry-handshake stub on the host-side
        // WlDevice, which injects the reply over the SAME IN vring + raised_irqs
        // self-wake the compositor path uses. This is what makes wl-handshake a
        // real host→guest regression gate. fds (shm) are unused by the handshake.
        hostWl()?.serveLocal(clientId, new Uint8Array(message.buffer));
      }
    },

    // Wayland Phase 4f: the guest refilled the IN avail ring; flush any IN
    // messages the host deferred for lack of a free inbuf. The VQ_IN kick lands
    // on the worker, which forwards it here (the host owns the IN vring).
    wayland_in_refill: (_message) => {
      hostWl()?.flushIn();
    },

    // Issue #10: a guest virtio-9p kick the task worker forwarded. The 9P server
    // is async + main-thread, so the worker can't service it — the host drains
    // the device's "requests" vq, runs each T-message through the server, writes
    // the R-message back, and raises the completion IRQ (raised_irqs self-wake).
    virtio9p_notify: (message) => {
      void hostNineP(message.dev)?.service(message.q >>> 0);
    },

    // Issue #10 (option 2): a guest virtio-console kick the task worker
    // forwarded. The console sink + input buffer are main-thread-bound, so the
    // worker can't service it — the host drains the transmitq to console_sink
    // (q1) or flushes pending host input into the receiveq (q0), then raises the
    // completion IRQ (raised_irqs self-wake). The device routes the queue index.
    virtioconsole_notify: (message) => {
      const idx = (message.dev >>> 0) - CONSOLE_BASE;
      hostConsole(idx)?.onNotify(message.q >>> 0);
    },

    // Issue #10 option 3: a guest virtio-vsock kick the task worker forwarded.
    // The vsock protocol + host socket callbacks are main-thread-bound, so the
    // worker can't service it — the host drives the kicked vq (tx drain / rx
    // refill / event) and raises the IRQ via the raised_irqs self-wake.
    virtiovsock_notify: (message) => {
      hostVsock()?.onNotify(message.q >>> 0);
    },

    // Issue #145: a guest virtio-snd kick the task worker forwarded. The PCM
    // sink (AudioWorklet / smoke recorder) is main-thread-bound, so the worker
    // can't service it — the host parses the kicked vq (control requests / tx
    // PCM periods), feeds the sink, and raises the IRQ via the raised_irqs
    // self-wake.
    virtiosnd_notify: (message) => {
      hostSnd()?.onNotify(message.q >>> 0);
    },

    // virtio-net: a frame the guest transmitted (worker owns TX). Enqueue it on
    // handle.net.readable for the pc-side tap. `frame` is a transferred
    // ArrayBuffer (the worker posted it with a transfer list).
    net_out: (message) => {
      // Gate: only forward guest-egress frames once the link is up AND a reader
      // is keeping up (desiredSize > 0). Before a tap attaches, frames would
      // buffer unbounded; after close/error, enqueue would throw in this handler.
      if (!netLinkUp || netController == null) return;
      const desired = netController.desiredSize;
      if (!(desired !== null && desired > 0)) return; // queue full — drop rather than buffer unbounded
      try {
        netController.enqueue(new Uint8Array(message.frame));
      } catch {
        // controller closed or errored — drop the frame rather than throw here
      }
    },

    // Wayland: the guest closed a ctx vfd (its Wayland client exited) — forward to
    // the host bridge so the compositor can tear down the matching server-side
    // client immediately (close its window, stop pumping events to a dead ctx).
    wayland_close: (message) => {
      const clientId = message.clientId >>> 0;
      if (wayland && typeof wayland.onClose === "function") {
        Promise.resolve(wayland.onClose(clientId)).catch((e) =>
          log("[wayland] onClose rejected: " + (e && e.stack ? e.stack : e)),
        );
      }
    },

    // Wayland: the guest wrote into, or closed, a pipe the host created and
    // passed it (a clipboard transfer out of the guest) — hand it to the bridge.
    wayland_pipe_data: (message) => {
      if (wayland && typeof wayland.onPipeData === "function") {
        Promise.resolve(
          wayland.onPipeData(message.pipe >>> 0, new Uint8Array(message.buffer)),
        ).catch((e) => log("[wayland] onPipeData rejected: " + (e && e.stack ? e.stack : e)));
      }
    },
    // A guest pipe opened or closed (ordered with the SENDs that carry it).
    wayland_guest_pipe: (message) => {
      hostWl()?.guestPipe(message.pipe >>> 0, !!message.open);
    },
    wayland_pipe_close: (message) => {
      if (wayland && typeof wayland.onPipeClose === "function") {
        Promise.resolve(wayland.onPipeClose(message.pipe >>> 0)).catch((e) =>
          log("[wayland] onPipeClose rejected: " + (e && e.stack ? e.stack : e)),
        );
      }
    },

    log: (message) => {
      log(message.message);
    },

    // pc: a worker's uncaught error/rejection, forwarded from the worker with its
    // real message + stack (see kernel-worker.js). A blob-URL module worker's
    // uncaught error reaches worker.onerror as a DETAIL-LESS ErrorEvent
    // ("[object Event]"), so the worker reports it here instead. Log through the
    // same "[worker error]" channel that hosts (pc's kernel-service) watch to
    // fail a hung boot — now carrying the real cause instead of the opaque event.
    fatal: (message) => {
      const detail = message.detail || "unknown worker error";
      console.error("[kernel worker error]", detail);
      log("[worker error] " + detail);
    },
  };

  // Generic over the method so the handler and its message stay correlated.
  const dispatch_message = <M extends WorkerMessageMethod>(
    data: WorkerMessageOf<M>,
    worker: RuntimeWorker,
  ) => {
    message_callbacks[data.method](data, worker);
  };

  /// Memory shared between all CPUs.
  // lib.dom types a memory's initial/maximum as number only; a memory64
  // (address "i64") takes BigInts, hence Ulong and the one cast below.
  const memory_descriptor = {
    initial: Ulong(30), // TODO: extract this automatically from vmlinux.
    maximum: Ulong(0x10000), // Allow the full 32-bit address space to be allocated.
    shared: true,
    address: "i" + arch_bits,
  };
  const memory = new WebAssembly.Memory(memory_descriptor as WebAssembly.MemoryDescriptor);

  /**
   * Create and run one CPU in a background thread (a Web Worker).
   *
   * This will run boot code for the CPU, and then drop to run the idle task. For CPU 0 this involves booting the entire
   * system, including bringing up secondary CPUs at the end, while for secondary CPUs, this just means some
   * book-keeping before dropping into their own idle tasks.
   */
  const make_cpu = (cpu: number, idle_task?: number) => {
    const options: CpuRunnerOptions = {
      runner_type: cpu == 0 ? "primary_cpu" : "secondary_cpu",
      idle_task: idle_task,
    };

    if (cpu == 0) {
      options.boot_cmdline = boot_cmdline;
      options.initrd = initrd;
      initrd = null; // allow gc
    }

    // idle_task is undefined for cpu 0, we will know it first when start_primary notifies us.
    const name = "CPU " + cpu + " [boot+idle]" + (cpu != 0 ? " (" + idle_task + ")" : "");

    const runner = make_vmlinux_runner(name, options);
    cpus.set(cpu, runner);
    if (cpu != 0) {
      if (idle_task === undefined) throw new Error("CPU " + cpu + " started without an idle task");
      tasks.set(idle_task, runner); // For CPU 0, start_primary does this registration for us.
    }
  };

  /**
   * Create and run one task. This task has been switch_to():ed by the scheduler for the first time.
   *
   * In the beginning, all tasks are serialized and have to cooperate to schedule eachother, but after secondary CPUs
   * are brought up, they can run concurrently (and will effectively be managed by the Wasm host OS). While we are not
   * able to suspend them from JS, the host OS will do that.
   */
  const make_task = (
    prev_task: number,
    new_task: number,
    name: string,
    user_executable: UserExecutable | null,
  ) => {
    // pc (new exec ABI): user_executable is the binary's byte range
    // ({bin_start,bin_end,data_start,table_start}) in the SHARED kernel memory.
    // Pass it straight to the new worker, which compiles it from shared memory.
    const options: TaskRunnerOptions = {
      runner_type: "task",
      prev_task: prev_task,
      new_task: new_task,
      user_executable: user_executable,
    };
    tasks.set(new_task, make_vmlinux_runner(name + " (" + new_task + ")", options));
  };

  const kill_task = (dead_task: number) => {
    const task = task_runner(dead_task);
    if (task.running) {
      // Case 1: current task is killing itself => we know that the reaped task is currently running (probably kthread).
      //
      // We need to delay killing the worker as it's still running. There is still some code for it to run, and
      // importantly, it needs to notify the next task to run on the CPU in serialize_me(). If the worker was
      // terminated before it was scheduled out, the dead task could deadlock its CPU on tasks[???].locks["serialize"].
      task.kill = true;
    } else {
      // Case 2: current task reaped another task => we know that the reaped task is not running. (kill == false).
      // Case 3: we get here from Case 1 as it eventually scheduled out, calling serialize_me(). (kill == true).
      task.worker.terminate();
      tasks.delete(dead_task);
    }
  };

  /// Create a runner for vmlinux. It will run in a Web Worker and execute some specified code.
  const make_vmlinux_runner = (name: string, options: RunnerOptions): Runner => {
    // Note: SharedWorker does not seem to allow WebAssembly Module or Memory instances posted.
    const worker = createModuleWorker(worker_url); // name dropped (Blob-shim path can't set it)

    const lock_words = {
      serialize: 0,
    };
    const locks: TaskLocks = {
      ...lock_words,
      _memory: new Int32Array(new SharedArrayBuffer(Object.keys(lock_words).length * 4)),
    };

    // Store for last task when wasm_serialize() returns in switch_to(). Needed for each task, both normal ones and each
    // CPUs idle tasks (first called init_task (PID 0), not to be confused with init (PID 1) which is a normal task).
    const last_task = new Uint32Array(new SharedArrayBuffer(4));

    worker.onerror = (e) => {
      // pc: surface the real cause instead of re-throwing the opaque Event.
      // A detail-less event has an empty message; the event itself is logged below.
      const message = e.message || "worker error (no message)";
      const detail = `${message} @ ${e.filename || "?"}:${e.lineno ?? 0}:${e.colno ?? 0}`;
      console.error("[kernel worker error]", detail, e.error ?? e);
      log("[worker error] " + detail);
    };

    // The protocol is trusted, not validated: an unknown method throws here.
    worker.onmessage = (message_event: { data: WorkerMessage }) => {
      const data = message_event.data;
      dispatch_message(data, worker);
    };

    worker.onmessageerror = (e) => {
      console.error("[kernel worker messageerror]", e);
      log("[worker messageerror]");
    };

    const init_msg: InitMessage = {
      ...options,
      method: "init",
      variant: variant,
      vmlinux: vmlinux,
      memory: memory,
      locks: locks,
      last_task: last_task,
      runner_name: name,
      virtio_queues: virtio_queues, // Wayland 1b: shared virtio queue layouts (SAB)
      squashfs: squashfs_sab, // #43: read-only base-system squashfs image (SAB), served as /dev/vdX
      // #177: RW state disk image + dirty bitmap (SABs), served as /dev/vdb
      stateDisk: state_sab,
      stateDiskDirty: state_dirty_sab,
      // pc (#128 MMU boot speed): snapshot of the compiled-Module cache (clones
      // share compiled code — cheap). Workers created before a module was first
      // compiled miss it and fall back to instrument+compile (then post it back).
      exec_modules: Array.from(exec_module_cache),
    };
    worker.postMessage(init_msg);

    return {
      worker: worker,
      locks: locks,
      last_task: last_task,
      running: true,
      kill: false,
    };
  };

  // Create the primary cpu, it will later on callback to us and we start secondaries.
  make_cpu(0);

  return {
    // Debug/post-mortem surface: the shared guest memory. A wedged guest can't
    // flush its printk ring to the console — a harness can scan this for the
    // unflushed BUG/Oops text instead (see the #129 fork-exit diagnosis).
    memory,

    // Issue #83: feed host input bytes to one console's tty (stdin) over its
    // single-port virtio-console receiveq. `idx` selects the hvc line (which
    // window/shell); queued + flushed via that console's main-thread
    // ConsoleVirtioDevice (raised_irqs self-wake), so bytes posted before the
    // guest sets up the receiveq stay pending and are delivered on the next refill.
    console_input: (idx: number, data: Uint8Array | string) => {
      const bytes = data instanceof Uint8Array ? data : text_encoder.encode(data);
      hostConsole(idx | 0)?.pushRx(bytes);
    },

    // Propagate a terminal winsize change to the guest tty. The console device
    // writes cols/rows into the shared config and raises its config-change irq;
    // the stock virtio-console driver re-reads config and hvc_resize()s the tty
    // (SIGWINCH). No-op before the console device exists (pre-attach).
    console_resize: (idx: number, cols: number, rows: number) => {
      hostConsole(idx | 0)?.setSize(cols | 0, rows | 0);
    },

    // Wayland Phase 4f: the SINGLE host→guest delivery path. The main-thread
    // compositor calls this for EVERY server→client event — replies,
    // xdg_surface.configure, wl_pointer/keyboard, frame callbacks, wl_buffer.release,
    // and server→client fds (the wl_keyboard keymap, passed in `fds`).
    //
    // Injected DIRECTLY on this (main) thread, NOT posted to the worker: when the
    // guest is idle its Worker is parked in arch_cpu_idle's wait64 and never
    // dequeues a postMessage (the 4e finding). The host WlDevice writes the IN
    // vring over the shared queue SAB and raiseHostWlIrq wakes the parked CPU —
    // this is also why no synchronous SAB reply is needed for SENDs (4f). injectIn
    // no-ops cleanly (logs "deferred") if the IN queue isn't set up yet
    // (pre-handshake) or the wake addr hasn't been published yet.
    // clientId: ctx vfd_id; bytes: wire bytes; fds: server→client fd payloads (keymap)
    wayland_push_in: (clientId: number, bytes: Uint8Array, fds?: WlFd[]) => {
      const dev = hostWl();
      if (!dev) {
        log("[wayland] push_in dropped: host idle-wake not armed yet");
        return;
      }
      dev.injectIn(clientId >>> 0, bytes, fds);
    },

    // Wayland: write into, or hang up, a GUEST pipe (a fd the guest passed in a
    // request, e.g. wl_data_offer.receive) — a clipboard transfer into the guest.
    wayland_pipe_write: (pipe: number, bytes: Uint8Array) => {
      const dev = hostWl();
      if (!dev) return log("[wayland] pipe write dropped: host idle-wake not armed yet");
      dev.pipeWrite(pipe >>> 0, bytes);
    },
    wayland_pipe_close: (pipe: number) => {
      const dev = hostWl();
      if (!dev) return log("[wayland] pipe close dropped: host idle-wake not armed yet");
      dev.pipeClose(pipe >>> 0);
    },

    // virtio-net guest networking. `readable` emits guest-egress ethernet
    // frames; writing a frame to `writable` injects it into the guest's RX vring.
    // `setLinkUp(up)` flips the reported VIRTIO_NET_S_LINK_UP config bit.
    net: {
      readable: netReadable,
      writable: netWritable,
      setLinkUp: (up: boolean) => {
        netLinkUp = !!up;
        hostNet()?.setLinkUp(up);
      },
    },

    // #177: pack dirty sectors from the RW state disk into CBHD bytes. Clears
    // the dirty bitmap so the next save is incremental. Keep this as a typed
    // array: Chromium may spill a very large Blob to transient backing storage
    // and later reject reads from it with NotReadableError.
    // Returns null when no persistable state disk was attached (harness stub).
    //
    // The caller-provided image is the baseline. Guest T_OUT requests mark the
    // shared bitmap, so packing it is incremental and never scans/re-emits the
    // populated baseline. Writes back to zero remain represented by dirty bits.
    saveDisk: () => {
      if (!state_persistable || !state_sab || !state_dirty_sab) return null;
      const image = new Uint8Array(state_sab);
      const dirty = new Uint8Array(state_dirty_sab);
      return packDirtySectors(image, dirty, { clear: true });
    },

    /** True when a caller-provided (persistable) RW state disk was attached. */
    hasStateDisk: () => state_persistable,
  };
};
