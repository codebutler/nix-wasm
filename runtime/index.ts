// index.js — public API of the linux-wasm runtime.
export {
  bootLinux,
  buildNinePRootCmdline,
  HVC_CONSOLES,
  DEFAULT_CMDLINE,
  NINEP_ROOT_MOUNT_TAG,
  NINEP_NIXSTORE_MOUNT_TAG,
  VW_DEV_9P_LINUXROOT,
  VW_DEV_9P_NIXSTORE,
} from "./boot.ts";
export type {
  BuildNinePRootCmdlineOptions,
  NinePRootBackend,
  NinePRootBootOptions,
} from "./boot.ts";
export { bootNixSystem } from "./boot-nix-system.ts";
export { ENGINE_ABI } from "./abi.js";
export { makeConsoleSession } from "./session.ts";
export { createNixCacheExport } from "./nix-cache.ts";
export { createNixStore, createLazyNixStore, isNixStoreEntryName } from "./nix-store.ts";
export type { LazyNixStoreOptions, LazyNixStoreVfs } from "./nix-store.ts";
export { MemVfs } from "./ninep/mem-vfs.ts";
export { createNinePPortServer } from "./ninep/port-server.ts";
export type {
  NinePMessagePortLike,
  NinePPortCacheMode,
  NinePPortInfo,
  NinePPortReply,
  NinePPortRequest,
  NinePPortServer,
} from "./ninep/port-server.ts";
export { virtioWasmIrq } from "./virtio/shared-queues.ts";
export {
  BLK_SECTOR,
  packDirtySectors,
  applyDirtyOverlay,
  dirtyBitmapBytes,
} from "./virtio/blk-disk.ts";
