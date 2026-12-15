// @ts-nocheck
import { test, expect } from "bun:test";
import { bootNixSystem } from "./boot-nix-system.ts";
import {
  buildNinePRootCmdline,
  DEFAULT_CMDLINE,
  NINEP_ROOT_MOUNT_TAG,
  NINEP_NIXSTORE_MOUNT_TAG,
  VW_DEV_9P_LINUXROOT,
  VW_DEV_9P_NIXSTORE,
} from "./boot.ts";

test("bytes-mode: vmlinux/initramfs become blob URLs; nixCacheBaseUrl drives the cache", async () => {
  let captured;
  const _bootLinux = async (args) => {
    captured = args;
    return { ok: true };
  };
  await bootNixSystem({
    vfs: {},
    vmlinux: new Uint8Array([0, 1, 2]),
    initramfs: new Uint8Array([3, 4, 5]),
    squashfs: new ArrayBuffer(8),
    nixCacheBaseUrl: "https://example.test/nc",
    _bootLinux,
  });
  expect(captured.vmlinuxUrl.startsWith("blob:")).toBe(true);
  expect(captured.initrdUrl.startsWith("blob:")).toBe(true);
  expect(captured.squashfs.byteLength).toBe(8);
  expect(typeof captured.nixCache.readBlob).toBe("function");
});

test("baseUrl-mode still derives artifact URLs from baseUrl", async () => {
  let captured;
  const _bootLinux = async (args) => {
    captured = args;
    return {};
  };
  await bootNixSystem({
    vfs: {},
    baseUrl: "https://x.test/art",
    squashfs: new ArrayBuffer(1),
    _bootLinux,
  });
  expect(captured.vmlinuxUrl).toBe("https://x.test/art/vmlinux.wasm");
  expect(captured.initrdUrl).toBe("https://x.test/art/initramfs.cpio.gz");
});

test("nix:false skips squashfs + nixCache", async () => {
  let captured;
  const _bootLinux = async (args) => {
    captured = args;
    return {};
  };
  await bootNixSystem({
    vfs: {},
    vmlinux: new Uint8Array([1]),
    initramfs: new Uint8Array([2]),
    nix: false,
    _bootLinux,
  });
  expect(captured.squashfs).toBeUndefined();
  expect(captured.nixCache).toBeUndefined();
});

test("ninepRoot mode skips automatic base.squashfs fetch and passes ninepRoot through", async () => {
  let captured;
  const _bootLinux = async (args) => {
    captured = args;
    return {};
  };
  const ninepRoot = {
    root: {},
    nixStore: {},
    arch: "wasm32-linux",
  };
  await bootNixSystem({
    vfs: {},
    baseUrl: "https://x.test/art",
    ninepRoot,
    _bootLinux,
  });
  expect(captured.squashfs).toBeUndefined();
  expect(captured.ninepRoot).toBe(ninepRoot);
  expect(captured.vmlinuxUrl).toBe("https://x.test/art/vmlinux.wasm");
  expect(captured.initrdUrl).toBe("https://x.test/art/initramfs.cpio.gz");
});

test("buildNinePRootCmdline matches pc#2562 ninep-boot-plan contract", () => {
  expect(NINEP_ROOT_MOUNT_TAG).toBe("linuxroot");
  expect(NINEP_NIXSTORE_MOUNT_TAG).toBe("nixstore");
  expect(VW_DEV_9P_LINUXROOT).toBe(16);
  expect(VW_DEV_9P_NIXSTORE).toBe(17);

  const cmdline = buildNinePRootCmdline({
    host: "yorenix",
    system: "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-wasm-system",
  });
  expect(cmdline).toContain("maxcpus=1");
  expect(cmdline).toContain("rcupdate.rcu_expedited=1");
  expect(cmdline).toContain("mitigations=off");
  expect(cmdline).toContain("root=linuxroot");
  expect(cmdline).toContain("rootfstype=9p");
  expect(cmdline).toContain("rootflags=trans=virtio,version=9p2000.L,msize=512000,cache=none");
  expect(cmdline).toContain("yore.root=9p");
  expect(cmdline).toContain("yore.switch_root=1");
  expect(cmdline).toContain("yore.arch=wasm32-linux");
  expect(cmdline).toContain("yore.nixstore=nixstore");
  expect(cmdline).toContain("yore.nixstore_aname=/nix/store/wasm32-linux");
  expect(cmdline).toContain(
    "yore.nixstore_flags=trans=virtio,version=9p2000.L,msize=512000,cache=loose,ro",
  );
  expect(cmdline).toContain("yore.host=yorenix");
  expect(cmdline).toContain("yore.system=/nix/store/0123456789abcdfghijklmnpqrsvwxyz-wasm-system");
  expect(Buffer.byteLength(cmdline + "\0")).toBeLessThan(512);
});

test("DEFAULT_CMDLINE includes #260 kernel boot tunings within COMMAND_LINE_SIZE", () => {
  expect(DEFAULT_CMDLINE).toContain("maxcpus=1");
  expect(DEFAULT_CMDLINE).toContain("rcupdate.rcu_expedited=1");
  expect(DEFAULT_CMDLINE).toContain("mitigations=off");
  expect(DEFAULT_CMDLINE).toContain("root=/dev/ram0");
  expect(DEFAULT_CMDLINE).toContain("rootfstype=ramfs");
  expect(Buffer.byteLength(DEFAULT_CMDLINE + "\0")).toBeLessThan(512);
});
