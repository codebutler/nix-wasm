// boot.js — boot the linux-wasm kernel and mount a VFS into it over 9P.
//
// Wiring:
//   - compile vmlinux.wasm + load the initramfs (BusyBox + pc-init),
//   - create the 9P server (createNinePServer) bound to the real VFS (which may
//     be window-bound or Node-side) and hand it to the kernel host as
//     `ninep_server`. The guest mounts it over the stock virtio-9p transport
//     (issue #10): the main-thread virtio-9p host devices run server.handle()
//     and raise the completion IRQ; the kernel's task-workers park in
//     p9_client_rpc until woken. No SAB ring / no synchronous host import.
//   - the kernel host spawns a Web Worker per CPU/task over a shared
//     WebAssembly.Memory; a worker forwards each 9P vq kick to the main thread.
//
// Multi-tty: the guest exposes HVC_CONSOLES consoles (hvc0..hvc{N-1}); pc-init
// respawns a shell on each. These ride N stock SINGLE-PORT virtio-console devices
// (issue #83): the kernel's virtio_console driver registers one hvc line per
// device SYNCHRONOUSLY at probe (so the console exists before init), replacing the
// retired bespoke hvc_wasm backend. `bootLinux()` returns a handle exposing every
// console as an independent byte duplex — `console(vtermno) → { write, onData,
// resize, reset }` — plus `consoleCount` and `kill()`. Output that arrives before
// a renderer attaches is buffered PER CONSOLE so no boot/prompt bytes are lost.

import { linux } from "./kernel-host.ts";
import { makeSharedQueues } from "./virtio/shared-queues.ts";
import { CONSOLE_DEVICES } from "./virtio/console-device.ts";
import { createNinePServer } from "./ninep/server.ts";
import type { NinePServer, NinePVfs } from "./ninep/server.ts";
import { createNinePPortServer } from "./ninep/port-server.ts";
import type { NinePMessagePortLike, NinePPortServer } from "./ninep/port-server.ts";

/** Standard virtio-9p mount tags and device indices for codebutler/pc#2562. */
export const NINEP_ROOT_MOUNT_TAG = "linuxroot";
export const NINEP_NIXSTORE_MOUNT_TAG = "nixstore";
export const VW_DEV_9P_LINUXROOT = 16;
export const VW_DEV_9P_NIXSTORE = 17;

/** A backend accepted for `ninepRoot.root` / `ninepRoot.nixStore`. */
export type NinePRootBackend = NinePServer | NinePVfs | NinePMessagePortLike;

/** Options for building a `rootfstype=9p` + `switch_root` kernel cmdline. */
export interface BuildNinePRootCmdlineOptions {
  readonly rootTag?: string;
  readonly nixStoreTag?: string;
  readonly nixStoreAname?: string;
  readonly arch?: string;
  readonly msize?: number;
  readonly rootCacheMode?: "none" | "loose";
  readonly nixStoreCacheMode?: "none" | "loose";
  readonly switchRoot?: boolean;
  readonly init?: string;
  readonly user?: string;
  readonly host?: string;
  readonly reset?: "system";
  readonly system?: string;
}

/**
 * Build a kernel command line for booting nix-wasm with a 9P2000.L guest root
 * (`rootfstype=9p` + `yore.switch_root=1`), matching pc's `ninep-boot-plan.ts`.
 */
export function buildNinePRootCmdline(options: BuildNinePRootCmdlineOptions = {}): string {
  const arch = options.arch ?? "wasm32-linux";
  const msize = options.msize ?? 500 * 1024;
  const rootTag = options.rootTag ?? NINEP_ROOT_MOUNT_TAG;
  const nixStoreTag = options.nixStoreTag ?? NINEP_NIXSTORE_MOUNT_TAG;
  const nixStoreAname = options.nixStoreAname ?? `/nix/store/${arch}`;
  const rootCache = options.rootCacheMode ?? "none";
  const nixStoreCache = options.nixStoreCacheMode ?? "loose";
  const rootFlags = `trans=virtio,version=9p2000.L,msize=${msize},cache=${rootCache}`;
  const nixStoreFlags = `trans=virtio,version=9p2000.L,msize=${msize},cache=${nixStoreCache},ro`;

  const tokens = [
    "maxcpus=1",
    "rcupdate.rcu_expedited=1",
    "mitigations=off",
    "console=hvc",
    "console=ttyS0",
    `init=${options.init ?? "/sbin/init"}`,
    `root=${rootTag}`,
    "rootfstype=9p",
    `rootflags=${rootFlags}`,
    "rw",
    "yore.root=9p",
    `yore.switch_root=${options.switchRoot === false ? "0" : "1"}`,
    `yore.arch=${arch}`,
    `yore.nixstore=${nixStoreTag}`,
    `yore.nixstore_aname=${nixStoreAname}`,
    `yore.nixstore_flags=${nixStoreFlags}`,
  ];
  if (options.user) tokens.push(`yore.user=${options.user}`);
  if (options.host) tokens.push(`yore.host=${options.host}`);
  if (options.reset === "system") tokens.push("yore.reset=system");
  if (options.system) tokens.push(`yore.system=${options.system}`);
  return tokens.join(" ");
}

/** 9P-backed Linux guest root boot options for `bootLinux` / `bootNixSystem`. */
export interface NinePRootBootOptions extends BuildNinePRootCmdlineOptions {
  /** Backing for `linuxroot` (dev 16): a `MessagePort`, `NinePServer`, or `NinePVfs`. */
  readonly root?: NinePRootBackend;
  /** Optional explicit cid passed to `root.handle(frame, cid)` (defaults to 3). */
  readonly rootCid?: number;
  /** Backing for `nixstore` (dev 17): a `MessagePort`, `NinePServer`, or `NinePVfs`. */
  readonly nixStore?: NinePRootBackend;
  /** Optional explicit cid passed to `nixStore.handle(frame, cid)` (defaults to 4). */
  readonly nixStoreCid?: number;
}

function isNinePServer(val: NinePRootBackend): val is NinePServer {
  return typeof (val as NinePServer).handle === "function";
}

function isMessagePortLike(val: NinePRootBackend): val is NinePMessagePortLike {
  return (
    typeof (val as NinePMessagePortLike).postMessage === "function" &&
    "onmessage" in (val as object)
  );
}

// Number of guest consoles (hvc0..hvc{N-1}) — one per Linux terminal window;
// hvc0 also carries the kernel boot log. One stock single-port virtio-console
// device per console (issue #83), so the count IS CONSOLE_DEVICES (which the
// kernel transport registers and the guest inittab's getty count must match).
// Exported under the historical name for the pc app that imports it.
export const HVC_CONSOLES = CONSOLE_DEVICES;

// maxcpus=1: a terminal needs no SMP parallelism, and single-CPU sidesteps the
// linux-wasm secondary-CPU bringup fragility. Paired with patches/0004 (which
// pins every user task to the boot CPU and never hot-plugs a CPU on demand) the
// guest runs strictly on CPU0 — which fixed most of the #108 "Aiee, killing
// interrupt handler!" panic (the old affinity code cpu_device_up()'d a fresh
// CPU per concurrent user task even at maxcpus=1, so busy multi-terminal
// sessions ran truly parallel and corrupted shared state). The residual
// single-CPU panic under extreme load (#118 — 8 terminals in tight fork loops)
// was a kernel shadow-stack overflow: each task had a 4K unguarded stack in
// linear memory, and deep reap/signal paths overran it into the neighbouring
// slab page (the captured wild pid->numbers[].ns). Fixed by patches/0005 (16K
// stacks) + CONFIG_SCHED_STACK_END_CHECK (a future overflow BUGs loudly at the
// culprit instead of corrupting silently). Repro: scripts/linux-demo/stress8.mjs.
// `console=hvc` binds the kernel console to hvc0, which is now the first
// single-port virtio-console device's hvc line (issue #83) instead of the retired
// hvc_wasm line. That device registers its console SYNCHRONOUSLY at probe (before
// init), so hvc0 exists when PID 1 opens /dev/console; early printk before the
// virtio probe is buffered by the kernel log and flushed once hvc0 registers.
// #260 kernel boot tunings (applied here and in buildNinePRootCmdline):
// - `rcupdate.rcu_expedited=1`: arch/wasm selects CONFIG_SMP (TREE_RCU) +
//   CONFIG_NO_HZ_FULL, so after rcu_end_inkernel_boot() normal synchronize_rcu()
//   waits multi-jiffy grace periods (12-42 ms per DHCP/netdev/mount teardown)
//   even on our single online CPU. Expedited RCU completes immediately.
// - `mitigations=off`: arch/wasm inherits CONFIG_CPU_MITIGATIONS=y from
//   arch/Kconfig; speculative-execution mitigations do nothing on Wasm, so turn
//   them off cleanly at early_param("mitigations").
const DEFAULT_CMDLINE =
  "maxcpus=1 rcupdate.rcu_expedited=1 mitigations=off root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0";

const enc = new TextEncoder();

/** The handle kernel-host's linux() resolves to. */
type KernelHost = Awaited<ReturnType<typeof linux>>;

/** Boot a linux-wasm kernel with a VFS mounted at /mnt/yore over 9P. */
export async function bootLinux(opts: {
  vfs: NinePVfs; // the async typed-record VFS (MemVfs in tests, pc vfs in prod)
  variant?: string; // 'wasm32_nommu' (default) | 'wasm64_nommu'
  vmlinuxUrl: string; // URL of the kernel wasm (required)
  initrdUrl: string; // URL of the initramfs.cpio.gz (required)
  cmdline?: string; // kernel command line
  onLog?: (text: string) => void; // host/diagnostic log sink
  squashfs?: ArrayBuffer; // #43: read-only base-system squashfs image, served to the guest as /dev/vdX over virtio-blk (copied into a SAB shared with every worker). Absent → blk device mounts empty.
  stateDisk?: { image: ArrayBuffer | SharedArrayBuffer | Uint8Array; onDirty?: () => void }; // #177: RW state disk (/dev/vdb); >64 MiB must be a full SharedArrayBuffer; saveDisk() packs incremental CBHD dirties
  nixCache?: NinePVfs; // a read-only Nix binary cache VFS (createNixCacheExport); registered as the `nixcache` 9P export, mounted at /nix-cache so in-guest nix substitutes from it (#141)
  /** codebutler/pc#2562: 9P2000.L guest root (`linuxroot` + `nixstore`) boot config. */
  ninepRoot?: NinePRootBootOptions;
  onModuleCached?: () => void; // fires when a streamed user binary finishes compiling + caching host-side — lets the UI close a "loading <tool>…" indicator (#141)
  wayland?: {
    sendOut: (clientId: number, buffer: Uint8Array, fds: (Uint8Array | { pipe: number })[]) => void;
    onClose?: (clientId: number) => void;
    onPipeData?: (pipe: number, bytes: Uint8Array) => void;
    onPipeClose?: (pipe: number) => void;
  }; // Phase 4f: worker→main Greenfield bridge (fire-and-forget); onClose = guest closed a ctx; a `{ pipe }` fd is a guest pipe (write it with pipeWrite); onPipeData/onPipeClose = the guest wrote into / closed a host pipe passed to it as a `{ pipe }` pushIn fd
  vsock?: { onReady: (device: import("./virtio/vsock-device.ts").VsockVirtioDevice) => void }; // issue #10 option 3: called once with the main-thread virtio-vsock device so a caller (the future pc /Ctl consumer) can device.listen(port, conn => …) over a standard AF_VSOCK channel
  ninepTrace?: (line: string) => void; // #151 diagnostic: opt-in host-side 9P RPC tracer (localizes 9P I/O under the software MMU); also enabled via the NINEP_TRACE env in node/CI
  snd?: { onReady: (device: import("./virtio/snd-device.ts").SndVirtioDevice) => void }; // issue #145: called once with the main-thread virtio-snd device so a caller (pc's AudioWorklet sink / a smoke's recorder) can device.setSink({ onPcm, … })
}): Promise<{
  consoleCount: number;
  memory: WebAssembly.Memory;
  console(vtermno: number): {
    write(b: Uint8Array | string): void;
    onData(cb: (b: Uint8Array) => void): () => void;
    resize(c: number, r: number): void;
    reset(): void;
  };
  pushIn(clientId: number, bytes: Uint8Array, fds?: (Uint8Array | { pipe: number })[]): void;
  pipeWrite(pipe: number, bytes: Uint8Array): void;
  pipeClose(pipe: number): void;
  net: {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    setLinkUp(up: boolean): void;
  };
  saveDisk(): Uint8Array | null;
  hasStateDisk(): boolean;
  kill(): void;
}> {
  const vfs = opts.vfs;
  const variant = opts.variant || "wasm32_nommu";
  // Console count is a fixed property of the transport (how many single-port
  // virtio-console devices it registers), not a caller knob — it must match the
  // guest inittab's getty count and CONSOLE_DEVICES.
  const consoleCount = HVC_CONSOLES;
  const vmlinuxUrl = opts.vmlinuxUrl;
  const initrdUrl = opts.initrdUrl;
  if (!vmlinuxUrl || !initrdUrl) {
    throw new Error("bootLinux: vmlinuxUrl and initrdUrl are required");
  }
  const onLog = opts.onLog || (() => {});

  const [vmlinux, initrd] = await Promise.all([
    WebAssembly.compile(await (await fetch(vmlinuxUrl)).arrayBuffer()),
    (await fetch(initrdUrl)).arrayBuffer(),
  ]);

  // Per-console output fan-out. Bytes for a console with no attached renderer
  // are buffered so its boot/prompt output survives the gap before onData().
  const sinks: Map<number, Set<(b: Uint8Array) => void>> = new Map();
  const backlog: Map<number, Uint8Array[]> = new Map();

  // The main-thread virtio-console device calls this as (port, bytes) for every
  // chunk of guest console output (port = hvc/vtermno index; bytes = Uint8Array).
  function emit(port: number, bytes: Uint8Array) {
    const vt = port | 0;
    const set = sinks.get(vt);
    if (!set || set.size === 0) {
      const q = backlog.get(vt) || [];
      q.push(bytes);
      backlog.set(vt, q);
      return;
    }
    for (const cb of set) cb(bytes);
  }

  // 9P server, driven by the virtio-9p host devices (kernel-host.js) over the
  // virtio_wasm transport. msize is the max bytes per 9P request/reply; 512 KB
  // matches what 9pnet_virtio negotiates (PAGE_SIZE*(VIRTQUEUE_NUM-3) ≈ 500 KB),
  // so big reads (e.g. a nix-env NAR fetch) aren't round-trip-bound on tiny
  // chunks. The server is transport-agnostic — it speaks bytes-in/bytes-out via
  // handle(frame, cid); the per-mount cid keeps each connection's state isolated.
  // Linux's stock virtio-9p transport caps msize at 500 KiB (512000 bytes).
  // Request that exact ceiling so the guest does not warn and silently clamp.
  const NINEP_MSIZE = 500 * 1024;
  // Register the user VFS at the root aname; the /nix-cache binary cache is
  // a second export when provided (#141).
  const exports: Record<string, NinePVfs> = { "/": vfs };
  if (opts.nixCache) exports.nixcache = opts.nixCache; // read-only Nix binary cache, pc-init mounts at /nix-cache + substituters=file:///nix-cache (#141)
  // #151 diagnostic: opt-in host-side 9P RPC trace to localize file I/O failing
  // under the software MMU (guest-copy-fault vs transport). Off by default;
  // enabled via opts.ninepTrace or the NINEP_TRACE env (node/CI only — the
  // browser has no `process`, so this stays undefined there).
  const g: typeof globalThis & { process?: { env?: Record<string, string | undefined> } } =
    globalThis;
  const proc = g.process;
  const ninepTrace =
    opts.ninepTrace ||
    (proc && proc.env && proc.env.NINEP_TRACE
      ? (line: string) => console.error(`[9p] ${line}`)
      : undefined);
  const ninepServer = createNinePServer({ exports, msize: NINEP_MSIZE, trace: ninepTrace });

  // codebutler/pc#2562: resolve optional dedicated `linuxroot` (dev 16) and
  // `nixstore` (dev 17) backends. Each may be a direct MessagePort (wrapped via
  // createNinePPortServer), a NinePServer (e.g. pc's dual-mount router), or a
  // NinePVfs (wrapped in createNinePServer). Track port adapters so kill() closes them.
  const portServers: NinePPortServer[] = [];
  const resolveNinePBackend = (backend: NinePRootBackend | undefined): NinePServer | undefined => {
    if (!backend) return undefined;
    if (isNinePServer(backend)) return backend;
    if (isMessagePortLike(backend)) {
      const ps = createNinePPortServer(backend, { msize: NINEP_MSIZE });
      portServers.push(ps);
      return ps;
    }
    return createNinePServer({ exports: { "/": backend }, msize: NINEP_MSIZE, trace: ninepTrace });
  };
  const ninepRootServer = resolveNinePBackend(opts.ninepRoot?.root);
  const ninepNixStoreServer = resolveNinePBackend(opts.ninepRoot?.nixStore);
  const effectiveCmdline =
    opts.cmdline || (opts.ninepRoot ? buildNinePRootCmdline(opts.ninepRoot) : DEFAULT_CMDLINE);

  // Wayland Phase 1 (1b): cross-worker virtio queue-layout store (SAB), threaded
  // into every task worker so a queue set up on the boot worker is serviceable
  // from a userspace task worker (same model as the 9P ring).
  const virtioQueues = makeSharedQueues();

  // Wayland Phase 4f: the caller's compositor bridge, passed straight through. A
  // guest VFD_SEND's bytes are posted out FIRE-AND-FORGET (kernel-host calls
  // `wayland.sendOut(clientId, buffer, fds)`); the host feeds them to Greenfield
  // and the server→client response — replies, configure, pointer/keyboard, frame
  // callbacks, the keymap fd — returns ASYNCHRONOUSLY over the IN queue via
  // `os.wayland_push_in`. There is no SAB reply channel: Wayland events are async
  // (the client never blocks on its own request), and the self-wake IN path can
  // wake a parked guest, so the old synchronous round-trip is gone (it dropped
  // steady-state frame callbacks — see wl-device.js / kernel-worker.js).
  const wayland:
    | {
        sendOut?: (
          clientId: number,
          buffer: Uint8Array,
          fds: (Uint8Array | { pipe: number })[],
        ) => void;
        onClose?: (clientId: number) => void;
        onPipeData?: (pipe: number, bytes: Uint8Array) => void;
        onPipeClose?: (pipe: number) => void;
      }
    | undefined = opts.wayland;
  let waylandPushIn: KernelHost["wayland_push_in"] | null = null; // os.wayland_push_in: the single async host→guest path
  let waylandPipeWrite: KernelHost["wayland_pipe_write"] | null = null; // os.wayland_pipe_write / _close: guest pipes
  let waylandPipeClose: KernelHost["wayland_pipe_close"] | null = null;

  const workerUrl = new URL("./kernel-worker.ts", import.meta.url);
  const os = await linux({
    worker_url: workerUrl,
    variant,
    vmlinux,
    boot_cmdline: effectiveCmdline,
    initrd,
    log: onLog,
    // The virtio-console output sink (issue #83): each single-port console
    // device's main-thread ConsoleVirtioDevice drains its transmitq and calls this
    // as (consoleIndex, bytes); emit fans out to that console's onData subscribers
    // (buffering per-console until one attaches). The guest's only console path.
    console_sink: emit,
    ninep_server: ninepServer, // #10: main-thread virtio-9p host devices service this
    ninep_root_server: ninepRootServer, // pc#2562: dev 16 ("linuxroot", IRQ 32)
    ninep_root_cid: opts.ninepRoot?.rootCid,
    ninep_nixstore_server: ninepNixStoreServer, // pc#2562: dev 17 ("nixstore", IRQ 33)
    ninep_nixstore_cid: opts.ninepRoot?.nixStoreCid,
    virtio_queues: virtioQueues,
    // #43: the read-only base-system squashfs served as /dev/vdX (virtio-blk).
    // An ArrayBuffer; kernel-host copies it once into a SharedArrayBuffer so
    // every task worker (any may service the blk vring) sees the same image.
    // Absent on a --no-nix / busybox-only boot (the blk device mounts empty).
    squashfs: opts.squashfs,
    // #177: RW state disk (/dev/vdb). Optional; when present, saveDisk() returns
    // CBHD bytes for host persistence.
    stateDisk: opts.stateDisk,
    wayland,
    // Issue #10 option 3: the virtio-vsock /Ctl bridge hook (passed straight
    // through). The host VsockVirtioDevice runs the vsock protocol; `vsock.onReady`
    // hands it to the caller so it can listen()/connect() over AF_VSOCK.
    vsock: opts.vsock,
    // Issue #145: the virtio-snd PCM sink hook (passed straight through). The
    // host SndVirtioDevice parses the control/tx traffic; `snd.onReady` hands it
    // to the caller so it can setSink() an AudioWorklet / recorder.
    snd: opts.snd,
    on_module_cached: opts.onModuleCached, // fires when a streamed binary finishes compiling+caching
  });

  // Now that the boot worker exists, wire the async IN sink so the compositor
  // bridge can deliver server→client messages (incl fds) to the guest.
  if (wayland) {
    waylandPushIn = os.wayland_push_in;
    waylandPipeWrite = os.wayland_pipe_write;
    waylandPipeClose = os.wayland_pipe_close;
  }

  let alive = true;
  return {
    /** How many hvc consoles this kernel exposes (hvc0..hvc{N-1}). */
    consoleCount,

    /** Debug/post-mortem: the shared guest memory (see kernel-host.js). */
    memory: os.memory,

    /** A byte duplex bound to one console port (vtermno = port/hvc index). */
    console(vtermno) {
      const vt = vtermno | 0;
      return {
        /** Feed bytes/text to this console's tty (stdin) over its receiveq. */
        write(data) {
          os.console_input(vt, typeof data === "string" ? enc.encode(data) : data);
        },
        /** Subscribe to this console's output; replays any pre-attach backlog. */
        onData(cb) {
          let set = sinks.get(vt);
          if (!set) sinks.set(vt, (set = new Set()));
          set.add(cb);
          const q = backlog.get(vt);
          if (q && q.length) {
            for (const b of q) cb(b);
            backlog.set(vt, []);
          }
          return () => set.delete(cb);
        },
        /** Set this console's window size (terminal resize). Propagated to the
         *  guest tty via the device's VIRTIO_CONSOLE_F_SIZE config-change
         *  interrupt, which drives hvc_resize() → SIGWINCH. */
        resize(cols, rows) {
          os.console_resize(vt, cols, rows);
        },
        /** Drop this console's buffered pre-attach output, so a recycled
         *  console doesn't replay the previous tenant's bytes on reuse. */
        reset() {
          backlog.set(vt, []);
        },
      };
    },

    /**
     * Deliver a server→client wayland message to the guest — the SINGLE async
     * host→guest path (Phase 4f). The compositor calls this for EVERY event
     * Greenfield emits: replies, xdg_surface.configure, pointer/keyboard, frame
     * callbacks, wl_buffer.release, and server→client fds (the keymap). The bytes
     * (+ any fds) go onto the IN vring and raise the IRQ, waking the guest if it
     * is parked in poll()/dispatch. No-op if the wayland bridge is not wired.
     * @param clientId guest ctx vfd_id
     * @param bytes wire bytes
     * @param fds server→client fd payloads:
     *   bytes (the keymap), or `{ pipe: n }`, host pipe n (n < 2^29) the guest
     *   writes into (wl_data_source.send) — reported through the bridge's
     *   onPipeData(n) and onPipeClose(n)
     */
    pushIn(clientId: number, bytes: Uint8Array, fds: (Uint8Array | { pipe: number })[]) {
      waylandPushIn?.(clientId, bytes, fds);
    },

    /**
     * Write into a guest pipe: a `{ pipe }` fd the guest passed in a request
     * (wl_data_offer.receive's fd, a clipboard paste into the guest).
     * @param pipe the `{ pipe }` id the bridge's sendOut carried
     * @param bytes
     */
    pipeWrite(pipe: number, bytes: Uint8Array) {
      waylandPipeWrite?.(pipe, bytes);
    },

    /** End a guest pipe: the guest reads end of file after what was written. */
    pipeClose(pipe) {
      waylandPipeClose?.(pipe);
    },

    /**
     * Guest networking (virtio-net eth0). The seam pc's js/vnet/ consumes:
     *   - `readable`: a ReadableStream<Uint8Array> of guest-egress ethernet frames.
     *   - `writable`: a WritableStream<Uint8Array>; writing a frame injects it into
     *     the guest's RX vring (host→guest), waking a parked idle CPU.
     *   - `setLinkUp(up)`: flips the reported link-status config bit.
     */
    net: os.net,

    /** #177: pack and clear incremental RW state-disk dirties (CBHD bytes), or null. */
    saveDisk() {
      return os.saveDisk ? os.saveDisk() : null;
    },

    /** #177: whether a RW state disk was attached at boot. */
    hasStateDisk() {
      return os.hasStateDisk ? os.hasStateDisk() : false;
    },

    /** Mark this boot handle dead. The 9P server is passive (driven by the
     *  guest's virtio-9p kicks — no background loop to stop); worker teardown is
     *  the caller's concern. */
    kill() {
      if (!alive) return;
      alive = false;
      for (const ps of portServers) {
        void ps.close();
      }
    },
  };
}

export { DEFAULT_CMDLINE };
