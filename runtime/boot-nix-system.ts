// boot-nix-system.js — the high-level boot every consumer uses. Two artifact
// sources:
//   • bytes-mode (pc#315): the caller passes vmlinux/initramfs/squashfs bytes
//     (read out of the mounted `linux` image — offline-capable) and a
//     `nixCacheBaseUrl` (the lazy R2 toolchain cache).
//   • baseUrl-mode (standalone harnesses/dev/CI): everything is fetched from a
//     single baseUrl holding vmlinux.wasm / initramfs.cpio.gz / base.squashfs /
//     nix-cache/.
// Returns the same handle as bootLinux.
//
// NOTE: bytes-mode uses URL.createObjectURL + fetch(blob:) — available in the
// browser/worker (where pc runs) and in bun; not in plain Node. Node harnesses
// use baseUrl-mode.
import { bootLinux } from "./boot.ts";
import type { NinePRootBootOptions } from "./boot.ts";
import { createNixCacheExport } from "./nix-cache.ts";
import type { NinePVfs } from "./ninep/server.ts";

export async function bootNixSystem(opts: {
  vfs: NinePVfs;
  baseUrl?: string | URL; // baseUrl-mode: dir holding the artifacts
  vmlinux?: ArrayBuffer | Blob; // bytes-mode: kernel wasm bytes
  initramfs?: ArrayBuffer | Blob; // bytes-mode: initramfs.cpio.gz bytes
  squashfs?: ArrayBuffer | (() => Promise<ArrayBuffer>); // optional in bytes-mode; omitted = no squashfs (preseeded state disk or 9P root)
  stateDisk?: { image: ArrayBuffer | SharedArrayBuffer | Uint8Array; onDirty?: () => void }; // #177: RW /dev/vdb; >64 MiB must be a full SharedArrayBuffer
  /** codebutler/pc#2562: 9P2000.L guest root (`linuxroot` + `nixstore`) boot config. */
  ninepRoot?: NinePRootBootOptions;
  nixCacheBaseUrl?: string; // bytes-mode: the lazy nix-cache base URL
  onModuleCached?: () => void;
  cmdline?: string;
  onLog?: (text: string) => void;
  nix?: boolean; // default true; false → busybox-only, no /nix
  wayland?: {
    sendOut: (clientId: number, buffer: Uint8Array, fds: (Uint8Array | { pipe: number })[]) => void;
    onClose?: (clientId: number) => void;
    onPipeData?: (pipe: number, bytes: Uint8Array) => void;
    onPipeClose?: (pipe: number) => void;
  }; // see bootLinux
  vsock?: { onReady: (device: import("./virtio/vsock-device.ts").VsockVirtioDevice) => void }; // issue #10 option 3: AF_VSOCK /Ctl bridge hook, passed through to bootLinux
  snd?: { onReady: (device: import("./virtio/snd-device.ts").SndVirtioDevice) => void }; // issue #145: virtio-snd PCM sink hook, passed through to bootLinux
  _bootLinux?: typeof bootLinux; // test seam
}): ReturnType<typeof bootLinux> {
  const bl = opts._bootLinux || bootLinux;
  const useNix = opts.nix !== false;

  const hasBaseUrl = opts.baseUrl != null;
  const base = hasBaseUrl
    ? new URL(
        String(opts.baseUrl).endsWith("/") ? String(opts.baseUrl) : String(opts.baseUrl) + "/",
        "file:///",
      )
    : null;
  // Only reached for an artifact the caller passed no bytes for; new URL(p, null)
  // threw here before, so name what is missing.
  const u = (p: string) => {
    if (!base) throw new Error(`bootNixSystem: no baseUrl to fetch ${p} from`);
    return new URL(p, base).href;
  };

  // Blob URLs exist in browsers and Node; a host without them can only boot
  // from URLs (baseUrl), not from bytes.
  const toUrl = (bytesOrBlob: ArrayBuffer | Blob): string => {
    const createObjectURL = (URL as { createObjectURL?: (blob: Blob) => string }).createObjectURL;
    if (!createObjectURL)
      throw new Error("bootNixSystem: this host cannot boot from bytes (no blob URLs)");
    return createObjectURL(bytesOrBlob instanceof Blob ? bytesOrBlob : new Blob([bytesOrBlob]));
  };

  const vmlinuxUrl = opts.vmlinux != null ? toUrl(opts.vmlinux) : u("vmlinux.wasm");
  const initrdUrl = opts.initramfs != null ? toUrl(opts.initramfs) : u("initramfs.cpio.gz");

  // The base store squashfs: caller-provided bytes (pc) or fetched from baseUrl.
  // When booting with a 9P guest root (`ninepRoot`), omit automatic base.squashfs
  // fetching unless the caller explicitly passed `squashfs`.
  let squashfs: ArrayBuffer | undefined;
  if (useNix) {
    if (typeof opts.squashfs === "function") squashfs = await opts.squashfs();
    else if (opts.squashfs) squashfs = opts.squashfs;
    // Preseeded installed images and 9P-root boots ship no squashfs.
    else if (hasBaseUrl && !opts.ninepRoot) {
      squashfs = await (await fetch(u("base.squashfs"))).arrayBuffer();
    }
  }

  const nixCacheBase =
    opts.nixCacheBaseUrl != null ? opts.nixCacheBaseUrl : hasBaseUrl ? u("nix-cache") : null;

  return bl({
    vfs: opts.vfs,
    vmlinuxUrl,
    initrdUrl,
    cmdline: opts.cmdline,
    onLog: opts.onLog,
    onModuleCached: opts.onModuleCached,
    wayland: opts.wayland,
    vsock: opts.vsock,
    snd: opts.snd,
    squashfs,
    stateDisk: opts.stateDisk,
    ninepRoot: opts.ninepRoot,
    nixCache: useNix && nixCacheBase ? createNixCacheExport(nixCacheBase) : undefined,
  });
}
