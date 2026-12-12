// shared-queues.js — cross-worker storage for virtio_wasm queue layouts
// (Linux/Wasm, "pc" Wayland Phase 1 1b).
//
// WHY: each task/CPU runs in its own Worker with its own kernel-worker.js module
// instance (its own device models). But the guest sets a queue up ONCE (on the
// boot worker, via wasm_virtio_setup_queue) and may KICK it later from a DIFFERENT
// worker (a userspace task on another worker servicing an ioctl). The vring bytes
// live in the shared WebAssembly.Memory, but the per-(dev,q) JS layout (desc/avail/
// used offsets, ring size) and the host-side avail cursor do NOT — they were only
// recorded in the boot worker. This mirrors 9P's problem, solved the same way: a
// small SharedArrayBuffer threaded into every worker via the init message, so any
// worker can reconstruct a queue's layout and share the avail cursor.
//
// Slot layout (one per (dev,q)), 9 x int32:
//   [0] desc_lo  [1] desc_hi  [2] avail_lo  [3] avail_hi
//   [4] used_lo  [5] used_hi  [6] num       [7] lastAvail (Atomics)  [8] valid

import type { VringLayout } from "./vring.ts";

const SLOT_WORDS = 9;
// Device-index capacity of the cross-worker table. Must cover every VW_DEV_*
// the transport registers: WL=0, BLK_STATE=1, NET=2, BLK=3, 9P_ROOT=4,
// 9P_NIXCACHE=5, SND=6, VSOCK=7, CONSOLE_BASE=8..15, and the codebutler/pc#2562
// 9P root channels 9P_LINUXROOT=16 / 9P_NIXSTORE=17. 32 covers indices 0..31.
export const MAX_VIRTIO_DEVS = 32;
const MAX_DEVS = MAX_VIRTIO_DEVS;

// Used-buffer IRQ mapping (must match drivers/virtio/virtio_wasm.c):
//   dev 0..15  -> IRQ 8..23   (VIRTIO_WASM_IRQ_BASE + dev)
//   console config IRQs 0..7  -> IRQ 24..31 (VW_CONSOLE_CONFIG_IRQ_BASE + idx)
//   dev 16..31 -> IRQ 32..47  (VIRTIO_WASM_EXT_IRQ_BASE + (dev - 16))
export const VIRTIO_WASM_IRQ_BASE = 8;
export const VIRTIO_WASM_EXT_IRQ_BASE = 32;

/** Compute the kernel used-buffer IRQ number for a virtio_wasm device index. */
export function virtioWasmIrq(dev: number): number {
  const id = dev >>> 0;
  return id < 16 ? VIRTIO_WASM_IRQ_BASE + id : VIRTIO_WASM_EXT_IRQ_BASE + (id - 16);
}
// Per-device queue capacity. A single-port virtio-console uses 2 vqs (rx/tx);
// virtio-vsock uses 3 (rx/tx/event), the ceiling here. 4 is a small safety
// margin. The SAB is MAX_DEVS*MAX_QS*9*4 bytes (2304 B at 16×4), threaded into
// every worker.
const MAX_QS = 4;
const QUEUE_WORDS = MAX_DEVS * MAX_QS * SLOT_WORDS;

// Per-device CONFIG region, appended after the queue region: one int32 per
// device packing the virtio-console window size — cols in the low 16 bits, rows
// in the high 16. WHY here: a single-port virtio-console's cols/rows are SET on
// the main thread (console_resize) but READ by wasm_virtio_config_read on
// whichever task worker the guest's config-change handler runs on (the same
// worker/main inversion the queue layouts solve). Storing the size in this
// already-cross-worker SAB lets the worker answer configRead with the value the
// main thread last wrote, race-free (Atomics; the size is written before the
// config-change irq is raised). Only console devices use it; others read 0.
const CONFIG_BASE = QUEUE_WORDS; // first config word
const CONFIG_WORDS = MAX_DEVS; // one per device
const TOTAL_WORDS = QUEUE_WORDS + CONFIG_WORDS;

export const VIRTIO_QUEUES_BYTES = TOTAL_WORDS * 4;

/** Allocate the shared queue-layout buffer (runtime/boot.js owns one). */
export function makeSharedQueues(): SharedArrayBuffer {
  return new SharedArrayBuffer(VIRTIO_QUEUES_BYTES);
}

function slotBase(dev: number, q: number): number {
  if (dev >= MAX_DEVS || q >= MAX_QS) {
    throw new Error(`[virtio] (dev=${dev},q=${q}) exceeds shared-queue table`);
  }
  return (dev * MAX_QS + q) * SLOT_WORDS;
}

/** Cross-worker view over a virtio queues SAB. */
export class SharedQueues {
  i32: Int32Array;

  constructor(sab: SharedArrayBuffer) {
    this.i32 = new Int32Array(sab);
  }

  /** Record a queue's vring layout (called from setupQueue, any worker). */
  set(
    dev: number,
    q: number,
    desc: number | bigint,
    avail: number | bigint,
    used: number | bigint,
    num: number | bigint,
  ): void {
    const b = slotBase(dev, q);
    const i = this.i32;
    i[b + 0] = Number(desc) & 0xffffffff;
    i[b + 1] = Math.floor(Number(desc) / 0x100000000);
    i[b + 2] = Number(avail) & 0xffffffff;
    i[b + 3] = Math.floor(Number(avail) / 0x100000000);
    i[b + 4] = Number(used) & 0xffffffff;
    i[b + 5] = Math.floor(Number(used) / 0x100000000);
    i[b + 6] = Number(num);
    Atomics.store(i, b + 7, 0); // reset host avail cursor
    Atomics.store(i, b + 8, 1); // valid
  }

  /** Whether a queue has been set up (in any worker). */
  has(dev: number, q: number): boolean {
    return Atomics.load(this.i32, slotBase(dev, q) + 8) === 1;
  }

  /** Read a queue's layout, or null if not set up. */
  get(dev: number, q: number): VringLayout | null {
    const b = slotBase(dev, q);
    if (Atomics.load(this.i32, b + 8) !== 1) return null;
    const i = this.i32;
    const u32 = (lo: number, hi: number): number => (i[lo] >>> 0) + (i[hi] >>> 0) * 0x100000000;
    return {
      desc: u32(b + 0, b + 1),
      avail: u32(b + 2, b + 3),
      used: u32(b + 4, b + 5),
      num: i[b + 6],
    };
  }

  /** Read the shared host-side avail cursor. */
  loadLastAvail(dev: number, q: number): number {
    return Atomics.load(this.i32, slotBase(dev, q) + 7) & 0xffff;
  }

  /** Store the shared host-side avail cursor. */
  storeLastAvail(dev: number, q: number, v: number): void {
    Atomics.store(this.i32, slotBase(dev, q) + 7, v & 0xffff);
  }

  /** Forget a queue (reset). */
  clear(dev: number, q: number): void {
    const b = slotBase(dev, q);
    Atomics.store(this.i32, b + 8, 0);
    Atomics.store(this.i32, b + 7, 0);
  }

  /**
   * Record a device's virtio-console window size (cols/rows), packed into one
   * word so both fields update atomically. Read back by getConfigSize from any
   * worker. cols/rows are clamped to u16.
   */
  setConfigSize(dev: number, cols: number, rows: number): void {
    if (dev >= MAX_DEVS) throw new Error(`[virtio] dev=${dev} exceeds config table`);
    const packed = ((rows & 0xffff) << 16) | (cols & 0xffff);
    Atomics.store(this.i32, CONFIG_BASE + dev, packed);
  }

  /** Read a device's window size. Returns {cols, rows} (0/0 if never set). */
  getConfigSize(dev: number): { cols: number; rows: number } {
    if (dev >= MAX_DEVS) throw new Error(`[virtio] dev=${dev} exceeds config table`);
    const packed = Atomics.load(this.i32, CONFIG_BASE + dev) >>> 0;
    return { cols: packed & 0xffff, rows: (packed >>> 16) & 0xffff };
  }
}
