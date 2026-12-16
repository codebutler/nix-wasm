// @ts-nocheck
// Regression tests for the /nix seed overlay and first-boot seed-closure
// registration (userspace/yore-seed-overlay.sh, userspace/bootstrap.nix,
// userspace/seed-root.nix, kernel.nix).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repo = resolve(import.meta.dir, "..");
const overlayScript = join(repo, "userspace/yore-seed-overlay.sh");
const bootstrapNix = join(repo, "userspace/bootstrap.nix");
const seedRootNix = join(repo, "userspace/seed-root.nix");
const kernelNix = join(repo, "kernel.nix");

describe("seed overlay + closure registration (userspace/yore-seed-overlay.sh)", () => {
  let root;
  let mountLog;
  let fakeMount;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "yore-seed-overlay-"));
    mountLog = join(root, "mount.log");
    fakeMount = join(root, "fake-mount");

    writeFileSync(
      fakeMount,
      `#!/bin/sh
printf '%s\n' "$*" >> "${mountLog}"
if [ -n "$FAIL_MOUNT_MATCH" ]; then
  case "$*" in
    *$FAIL_MOUNT_MATCH*) exit 1 ;;
  esac
fi
exit 0
`,
    );
    chmodSync(fakeMount, 0o755);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function runHelper(body, extraEnv = {}) {
    const script = `. "${overlayScript}"\n${body}\n`;
    return spawnSync("sh", ["-c", script], {
      env: {
        ...process.env,
        YORE_OVERLAY_ROOT: root,
        YORE_MOUNT_CMD: fakeMount,
        YORE_SEED_BLK: "/dev/vda",
        ...extraEnv,
      },
      encoding: "utf8",
    });
  }

  test("MMU (forkMode) backs overlayfs upperdir/workdir with tmpfs for xattr/whiteout support", () => {
    const res = runHelper("mount_seed_overlay", { YORE_FORK_MODE: "1" });
    expect(res.status, res.stderr).toBe(0);

    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(mounts).toEqual([
      `-t tmpfs -o size=75% tmpfs ${root}/run/nix-overlay`,
      `-t squashfs -o ro /dev/vda ${root}/mnt/nix-ro`,
      `-t overlay overlay -o lowerdir=${root}/mnt/nix-ro,upperdir=${root}/run/nix-overlay/nix-upper,workdir=${root}/run/nix-overlay/nix-work ${root}/nix`,
    ]);
    expect(existsSync(join(root, "run/nix-overlay/nix-upper"))).toBe(true);
    expect(existsSync(join(root, "run/nix-overlay/nix-work"))).toBe(true);
  });

  test("MMU falls back cleanly to /run if tmpfs mount fails", () => {
    const res = runHelper("mount_seed_overlay", {
      YORE_FORK_MODE: "1",
      FAIL_MOUNT_MATCH: "-t tmpfs",
    });
    expect(res.status, res.stderr).toBe(0);

    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(mounts).toEqual([
      `-t tmpfs -o size=75% tmpfs ${root}/run/nix-overlay`,
      `-t squashfs -o ro /dev/vda ${root}/mnt/nix-ro`,
      `-t overlay overlay -o lowerdir=${root}/mnt/nix-ro,upperdir=${root}/run/nix-upper,workdir=${root}/run/nix-work ${root}/nix`,
    ]);
  });

  test("NOMMU (YORE_FORK_MODE=0) skips tmpfs and mounts overlay over /run", () => {
    const res = runHelper("mount_seed_overlay", { YORE_FORK_MODE: "0" });
    expect(res.status, res.stderr).toBe(0);

    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(mounts).toEqual([
      `-t squashfs -o ro /dev/vda ${root}/mnt/nix-ro`,
      `-t overlay overlay -o lowerdir=${root}/mnt/nix-ro,upperdir=${root}/run/nix-upper,workdir=${root}/run/nix-work ${root}/nix`,
    ]);
  });

  test("registers seeded closure via nix-store --load-db on first boot only", () => {
    const sysPath = "/nix/store/aaaa-yore-system";
    const binDir = join(root, sysPath, "sw/bin");
    const regFile = join(root, "nix/var/nix/seed-registration");
    const dbFile = join(root, "nix/var/nix/db/db.sqlite");
    const loadLog = join(root, "load-db.log");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(root, "nix/var/nix"), { recursive: true });
    writeFileSync(regFile, "/nix/store/bbbb-zlib\nsha256:0000\n123\n\n0\n");
    writeFileSync(
      join(binDir, "nix-store"),
      `#!/bin/sh
printf 'HOME=%s ARGS=%s\n' "$HOME" "$*" >> "${loadLog}"
cat >> "${loadLog}"
printf 'sqlite-db\n' > "${dbFile}"
exit 0
`,
    );
    chmodSync(join(binDir, "nix-store"), 0o755);

    const first = runHelper(`yore_register_seed_closure "${sysPath}"`, { HOME: "/" });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("yore: registered seed Nix closure");
    expect(readFileSync(loadLog, "utf8")).toContain("HOME=/root ARGS=--load-db\n");
    expect(readFileSync(loadLog, "utf8")).toContain("/nix/store/bbbb-zlib");

    // Second call (warm boot with existing db.sqlite) must be a no-op.
    const beforeSecond = readFileSync(loadLog, "utf8");
    const second = runHelper(`yore_register_seed_closure "${sysPath}"`, { HOME: "/" });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).not.toContain("registered seed Nix closure");
    expect(readFileSync(loadLog, "utf8")).toBe(beforeSecond);
  });

  test("skips registration silently when seed-registration is absent", () => {
    const sysPath = "/nix/store/aaaa-yore-system";
    const res = runHelper(`yore_register_seed_closure "${sysPath}"`);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("");
  });

  test("kernel.nix, bootstrap.nix, and seed-root.nix wire TMPFS_XATTR + seed registration", () => {
    const kernelText = readFileSync(kernelNix, "utf8");
    expect(kernelText).toContain("--enable CONFIG_TMPFS_XATTR");
    expect(kernelText).toMatch(/grep -qE "\^CONFIG_TMPFS_XATTR=y"/);

    const bootstrapText = readFileSync(bootstrapNix, "utf8");
    expect(bootstrapText).toContain("builtins.readFile ./yore-seed-overlay.sh");
    expect(bootstrapText).toContain('yore_register_seed_closure "$sys"');
    expect(bootstrapText).toContain("ln -sfn /proc/self/fd /dev/fd");
    expect(bootstrapText).toContain("ln -sfn /proc/self/fd/0 /dev/stdin");

    const nativeCCText = readFileSync(join(repo, "toolchain/native-bootstrap-cc.nix"), "utf8");
    expect(nativeCCText).toContain("_wasmNativeCCRole");
    expect(nativeCCText).not.toContain("getTargetRole");
    expect(nativeCCText).not.toContain("getHostRoleEnvHook");
    expect(nativeCCText).toContain("PKG_CONFIG_PATH");
    expect(nativeCCText).toContain("dontLink=1");

    const seedRootText = readFileSync(seedRootNix, "utf8");
    expect(seedRootText).toContain("cp ${closure}/registration $out/nix/var/nix/seed-registration");

    const depsOverlayText = readFileSync(join(repo, "deps-overlay.nix"), "utf8");
    expect(depsOverlayText).toContain("bash_cv_func_sigsetjmp=missing");
    expect(depsOverlayText).toContain("-Ud_sigsetjmp");
    expect(depsOverlayText).toContain("-mllvm -wasm-enable-sjlj");

    const forkStdenvText = readFileSync(join(repo, "toolchain/wasm-fork-stdenv.nix"), "utf8");
    expect(forkStdenvText).toContain("--enable-exception-handling");
    expect(forkStdenvText).toContain("--optimize-level=2 --shrink-level=1");

    const muslForkPatch = readFileSync(
      join(repo, "patches/musl/0010-fork-asyncify-seam.patch"),
      "utf8",
    );
    expect(muslForkPatch).toContain("char stack[524288]");
    // ctl MUST precede stack inside __wasm_fork_buf so upward unwind growth
    // cannot overwrite ctl.{cur,end}.
    expect(muslForkPatch.indexOf("struct { unsigned cur, end; } ctl;")).toBeLessThan(
      muslForkPatch.indexOf("char stack[524288]"),
    );

    const wasmNativeText = readFileSync(join(repo, "userspace/wasm-native.nix"), "utf8");
    expect(wasmNativeText).toContain("coreutils = seededBusybox;");
    expect(wasmNativeText).toContain("versionCheckHook = nativeVersionCheckHook;");

    const e2eText = readFileSync(join(repo, "runtime/demo/node/native-nixpkgs-e2e.mjs"), "utf8");
    expect(e2eText).toContain("let p = import /root/.nix-defexpr/nixpkgs; in");
    expect(e2eText).not.toContain("import /root/.nix-defexpr/nixpkgs {}");
  });
});
