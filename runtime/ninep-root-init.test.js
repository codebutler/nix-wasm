// @ts-nocheck
// Tests for userspace/yore-ninep-root.sh — the 9P2000.L guest root
// (`rootfstype=9p`) + `switch_root` bootstrap path (codebutler/pc#2562).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  readlinkSync,
  readFileSync,
  existsSync,
  rmSync,
  chmodSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repo = resolve(import.meta.dir, "..");
const ninepScript = join(repo, "userspace/yore-ninep-root.sh");

describe("9P root initramfs bootstrap (userspace/yore-ninep-root.sh)", () => {
  let root;
  let newroot;
  let initrdBin;
  let udhcpcScript;
  let cmdlineFile;
  let mountLog;
  let fakeMount;
  let fakeSwitchRoot;
  let fakeChroot;
  let execLog;
  let fakeExec;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "yore-ninep-init-"));
    newroot = join(root, "newroot");
    initrdBin = join(root, "initrd-bin");
    udhcpcScript = join(root, "udhcpc.script");
    cmdlineFile = join(root, "cmdline");
    mountLog = join(root, "mount.log");
    execLog = join(root, "exec.log");
    fakeMount = join(root, "fake-mount");
    fakeSwitchRoot = join(root, "fake-switch-root");
    fakeChroot = join(root, "fake-chroot");
    fakeExec = join(root, "fake-exec");

    mkdirSync(initrdBin, { recursive: true });
    writeFileSync(join(initrdBin, "busybox"), "#!/bin/sh\necho busybox\n");
    chmodSync(join(initrdBin, "busybox"), 0o755);
    for (const applet of ["sh", "init", "getty", "login", "mount", "udhcpc"]) {
      symlinkSync("busybox", join(initrdBin, applet));
    }
    for (const tool of ["sommelier", "ninepd", "yorectl"]) {
      writeFileSync(join(initrdBin, tool), `#!/bin/sh\necho ${tool}\n`);
      chmodSync(join(initrdBin, tool), 0o755);
    }
    writeFileSync(udhcpcScript, "#!/bin/sh\nexit 0\n");
    chmodSync(udhcpcScript, 0o755);

    // Fake mount records every invocation; optional env vars simulate mount failures.
    writeFileSync(
      fakeMount,
      `#!/bin/sh
printf '%s\n' "$*" >> "${mountLog}"
if [ -n "$FAIL_MOUNT_MATCH" ]; then
  case "$*" in
    *$FAIL_MOUNT_MATCH*) exit 1 ;;
  esac
fi
if [ -n "$FAIL_MOUNT_WITHOUT_ANAME" ]; then
  case "$*" in
    *"$FAIL_MOUNT_WITHOUT_ANAME"*)
      case "$*" in
        *aname=*) ;;
        *) exit 1 ;;
      esac
      ;;
  esac
fi
exit 0
`,
    );
    chmodSync(fakeMount, 0o755);

    writeFileSync(
      fakeSwitchRoot,
      `#!/bin/sh
printf 'switch_root %s\n' "$*" >> "${execLog}"
exit 0
`,
    );
    chmodSync(fakeSwitchRoot, 0o755);

    writeFileSync(
      fakeChroot,
      `#!/bin/sh
printf 'chroot %s\n' "$*" >> "${execLog}"
exit 0
`,
    );
    chmodSync(fakeChroot, 0o755);

    writeFileSync(
      fakeExec,
      `#!/bin/sh
printf 'exec %s\n' "$*" >> "${execLog}"
exit 0
`,
    );
    chmodSync(fakeExec, 0o755);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function runNinepBootstrap(cmdline, extraEnv = {}) {
    writeFileSync(cmdlineFile, cmdline + "\n");
    const runner = `. "${ninepScript}"\nyore_try_ninep_root\n`;
    return spawnSync("sh", ["-c", runner], {
      env: {
        ...process.env,
        YORE_CMDLINE_FILE: cmdlineFile,
        YORE_NEWROOT: newroot,
        YORE_INITRD_BIN: initrdBin,
        YORE_INITRD_UDHCPC_SCRIPT: udhcpcScript,
        YORE_MOUNT_CMD: fakeMount,
        YORE_SWITCH_ROOT_CMD: fakeSwitchRoot,
        YORE_CHROOT_CMD: fakeChroot,
        YORE_FORK_MODE: "1",
        YORE_NIXPKGS_CHANNEL: "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-wasm-nixpkgs-channel",
        ...extraEnv,
      },
      encoding: "utf8",
    });
  }

  function runStage2(extraEnv = {}) {
    return spawnSync("sh", [join(newroot, "run/yore-stage2")], {
      env: {
        ...process.env,
        YORE_STAGE2_ROOT: newroot,
        YORE_STAGE2_EXEC_CMD: fakeExec,
        ...extraEnv,
      },
      encoding: "utf8",
    });
  }

  test("legacy ramfs cmdline does not activate 9P root (preserves fallback path)", () => {
    const res = runNinepBootstrap(
      "maxcpus=1 rcupdate.rcu_expedited=1 mitigations=off root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0",
    );
    expect(res.status).toBe(1);
    expect(existsSync(mountLog)).toBe(false);
    expect(existsSync(newroot)).toBe(false);
  });

  test("cold empty 9P root seeds binaries, mounts nixstore + virtual fs, and runs switch_root", () => {
    const cmdline =
      "maxcpus=1 rcupdate.rcu_expedited=1 mitigations=off console=hvc console=ttyS0 init=/sbin/init root=linuxroot rootfstype=9p " +
      "rootflags=trans=virtio,version=9p2000.L,msize=512000,cache=none rw " +
      "yore.root=9p yore.switch_root=1 yore.arch=wasm32-linux " +
      "yore.nixstore=nixstore yore.nixstore_aname=/nix/store/wasm32-linux " +
      "yore.nixstore_flags=trans=virtio,version=9p2000.L,msize=512000,cache=loose,ro";

    const res = runNinepBootstrap(cmdline);
    expect(res.status, res.stderr).toBe(0);

    // Verify cold-boot seeding into /newroot
    expect(existsSync(join(newroot, ".yore-ninep-seeded"))).toBe(true);
    expect(existsSync(join(newroot, "bin/busybox"))).toBe(true);
    expect(readlinkSync(join(newroot, "bin/sh"))).toBe("busybox");
    expect(readlinkSync(join(newroot, "bin/getty"))).toBe("busybox");
    expect(readlinkSync(join(newroot, "sbin/init"))).toBe("../bin/busybox");
    expect(existsSync(join(newroot, "bin/sommelier"))).toBe(true);
    expect(existsSync(join(newroot, "bin/ninepd"))).toBe(true);
    expect(existsSync(join(newroot, "bin/yorectl"))).toBe(true);
    expect(existsSync(join(newroot, "usr/share/udhcpc/default.script"))).toBe(true);
    expect(existsSync(join(newroot, "nix/store"))).toBe(true);
    expect(existsSync(join(newroot, "home"))).toBe(true);

    // Verify mount calls: linuxroot (cache=none), nixstore (cache=loose,ro), tmpfs /tmp & /run, moves
    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(mounts[0]).toBe(
      `-t 9p -o trans=virtio,version=9p2000.L,msize=512000,cache=none linuxroot ${newroot}`,
    );
    expect(mounts[1]).toBe(
      `-t 9p -o trans=virtio,version=9p2000.L,msize=512000,cache=loose,ro nixstore ${newroot}/nix/store`,
    );
    expect(mounts).toContain(`-t tmpfs -o mode=1777 none ${newroot}/tmp`);
    expect(mounts).toContain(`-t tmpfs -o mode=0755 none ${newroot}/run`);
    expect(mounts).toContain(`--move /proc ${newroot}/proc`);
    expect(mounts).toContain(`--move /sys ${newroot}/sys`);
    expect(mounts).toContain(`--move /dev ${newroot}/dev`);

    // Verify switch_root handoff to /run/yore-stage2
    const execs = readFileSync(execLog, "utf8").trim().split("\n");
    expect(execs).toEqual([`switch_root ${newroot} /bin/sh /run/yore-stage2`]);

    // Run generated stage-2 against the cold minimal root: seeds minimal /etc and execs /sbin/init
    const st2 = runStage2();
    expect(st2.status, st2.stderr).toBe(0);
    expect(existsSync(join(newroot, "etc/passwd"))).toBe(true);
    expect(existsSync(join(newroot, "etc/group"))).toBe(true);
    expect(existsSync(join(newroot, "etc/inittab"))).toBe(true);
    expect(readFileSync(execLog, "utf8")).toContain("exec /sbin/init");
  });

  test("warm existing 9P root skips re-seeding, preserves user files, and boots Nix system profile", () => {
    mkdirSync(join(newroot, "bin"), { recursive: true });
    mkdirSync(join(newroot, "home"), { recursive: true });
    mkdirSync(join(newroot, "etc"), { recursive: true });
    mkdirSync(join(newroot, "nix/var/nix/profiles"), { recursive: true });
    const sysStorePath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-wasm-system";
    const sysRealDir = join(newroot, sysStorePath);
    mkdirSync(sysRealDir, { recursive: true });
    writeFileSync(join(newroot, "bin/busybox"), "#!/bin/sh\necho custom-warm-busybox\n");
    chmodSync(join(newroot, "bin/busybox"), 0o755);
    writeFileSync(join(newroot, ".yore-ninep-seeded"), "seeded=existing\n");
    writeFileSync(join(newroot, "home/notes.txt"), "keep me\n");
    writeFileSync(join(sysRealDir, "init"), "#!/bin/sh\n");
    chmodSync(join(sysRealDir, "init"), 0o755);
    writeFileSync(
      join(sysRealDir, "activate"),
      `#!/bin/sh\nprintf 'activated:%s\n' "$1" > "${join(newroot, "activated.txt")}"\n`,
    );
    symlinkSync(sysStorePath, join(newroot, "nix/var/nix/profiles/system-1-link"));
    symlinkSync("system-1-link", join(newroot, "nix/var/nix/profiles/system"));

    const res = runNinepBootstrap("root=linuxroot rootfstype=9p yore.root=9p yore.switch_root=1");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("9p root already seeded (warm boot)");
    // Existing busybox binary was NOT overwritten
    expect(readFileSync(join(newroot, "bin/busybox"), "utf8")).toContain("custom-warm-busybox");
    expect(readFileSync(join(newroot, "home/notes.txt"), "utf8")).toBe("keep me\n");

    const st2 = runStage2();
    expect(st2.status, st2.stderr).toBe(0);
    expect(readFileSync(join(newroot, "activated.txt"), "utf8")).toBe(
      `activated:${sysStorePath}\n`,
    );
    expect(readFileSync(execLog, "utf8")).toContain(`exec ${sysStorePath}/init`);
    expect(readFileSync(join(newroot, "root/.nix-defexpr/nixpkgs/default.nix"), "utf8")).toContain(
      "wasm-nixpkgs-channel",
    );
  });

  test("reset-by-delete (empty root) re-seeds cleanly after folder deletion", () => {
    const first = runNinepBootstrap("root=linuxroot rootfstype=9p yore.root=9p");
    expect(first.status).toBe(0);
    expect(existsSync(join(newroot, ".yore-ninep-seeded"))).toBe(true);

    // Simulate user deleting /Home/Library/linux in Filer
    rmSync(newroot, { recursive: true, force: true });
    expect(existsSync(newroot)).toBe(false);

    const second = runNinepBootstrap("root=linuxroot rootfstype=9p yore.root=9p");
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("seeding base binaries into 9p root");
    expect(existsSync(join(newroot, "bin/busybox"))).toBe(true);
    expect(existsSync(join(newroot, ".yore-ninep-seeded"))).toBe(true);
  });

  test("yore.reset=system clears system state while preserving /home", () => {
    mkdirSync(join(newroot, "home"), { recursive: true });
    mkdirSync(join(newroot, "etc"), { recursive: true });
    writeFileSync(join(newroot, "home/user.txt"), "precious\n");
    writeFileSync(join(newroot, "etc/stale.conf"), "old\n");
    writeFileSync(join(newroot, ".yore-ninep-seeded"), "seeded=old\n");
    mkdirSync(join(newroot, "bin"), { recursive: true });
    writeFileSync(join(newroot, "bin/busybox"), "old\n");
    chmodSync(join(newroot, "bin/busybox"), 0o755);

    const res = runNinepBootstrap("root=linuxroot rootfstype=9p yore.root=9p yore.reset=system");
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(newroot, "home/user.txt"), "utf8")).toBe("precious\n");
    expect(existsSync(join(newroot, "etc/stale.conf"))).toBe(false);
    expect(readFileSync(join(newroot, "bin/busybox"), "utf8")).toContain("echo busybox");
  });

  test("yore.system selects a lazy /nix/store system path on cold boot", () => {
    const sysStorePath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-wasm-system";
    const sysRealDir = join(newroot, sysStorePath);
    mkdirSync(sysRealDir, { recursive: true });
    writeFileSync(join(sysRealDir, "init"), "#!/bin/sh\n");
    chmodSync(join(sysRealDir, "init"), 0o755);
    writeFileSync(join(sysRealDir, "activate"), "#!/bin/sh\nexit 0\n");

    const res = runNinepBootstrap(
      `root=linuxroot rootfstype=9p yore.root=9p yore.system=${sysStorePath}`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system"))).toBe("system-1-link");
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system-1-link"))).toBe(sysStorePath);

    const st2 = runStage2();
    expect(st2.status, st2.stderr).toBe(0);
    expect(readFileSync(execLog, "utf8")).toContain(`exec ${sysStorePath}/init`);
  });

  test("yore.system accepts an absolute /nix/store/... symlink for init before switch_root", () => {
    const sysStorePath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-wasm-system";
    const initTarget = "/nix/store/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-wasm-init/bin/init";
    const sysRealDir = join(newroot, sysStorePath);
    mkdirSync(sysRealDir, { recursive: true });
    // Before switch_root, /nix/store is mounted at $NEWROOT/nix/store, so an
    // absolute symlink into /nix/store/... is dangling on the pre-switch_root view.
    symlinkSync(initTarget, join(sysRealDir, "init"));
    writeFileSync(join(sysRealDir, "activate"), "#!/bin/sh\nexit 0\n");

    const res = runNinepBootstrap(
      `root=linuxroot rootfstype=9p yore.root=9p yore.system=${sysStorePath}`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`selected 9p system profile ${sysStorePath}`);
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system"))).toBe("system-1-link");
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system-1-link"))).toBe(sysStorePath);

    const st2 = runStage2();
    expect(st2.status, st2.stderr).toBe(0);
    expect(readFileSync(execLog, "utf8")).toContain(`exec ${sysStorePath}/init`);
  });

  test("yore.system does not overwrite an existing dangling-before-switch_root system profile", () => {
    const existingSys = "/nix/store/11111111111111111111111111111111-existing-system";
    const cmdlineSys = "/nix/store/22222222222222222222222222222222-cmdline-system";
    mkdirSync(join(newroot, "nix/var/nix/profiles"), { recursive: true });
    mkdirSync(join(newroot, cmdlineSys), { recursive: true });
    symlinkSync("/nix/store/zzzz-init/bin/init", join(newroot, cmdlineSys, "init"));
    symlinkSync(existingSys, join(newroot, "nix/var/nix/profiles/system-2-link"));
    symlinkSync("system-2-link", join(newroot, "nix/var/nix/profiles/system"));

    const res = runNinepBootstrap(
      `root=linuxroot rootfstype=9p yore.root=9p yore.system=${cmdlineSys}`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system"))).toBe("system-2-link");
    expect(readlinkSync(join(newroot, "nix/var/nix/profiles/system-2-link"))).toBe(existingSys);
  });

  test("nixstore mount falls back to explicit aname= when unanchored mount fails", () => {
    const res = runNinepBootstrap(
      "root=linuxroot rootfstype=9p yore.nixstore=nixstore yore.nixstore_aname=/nix/store/wasm32-linux",
      { FAIL_MOUNT_WITHOUT_ANAME: "nixstore" },
    );
    expect(res.status, res.stderr).toBe(0);
    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(
      mounts.some(
        (line) => line.includes("nixstore") && line.includes("aname=/nix/store/wasm32-linux"),
      ),
    ).toBe(true);
  });

  test("NOMMU (YORE_FORK_MODE=0) adapts cache=none -> cache=loose,ignoreqv and uses ramfs", () => {
    const res = runNinepBootstrap(
      "root=linuxroot rootfstype=9p rootflags=trans=virtio,version=9p2000.L,msize=512000,cache=none " +
        "yore.nixstore=nixstore yore.nixstore_flags=trans=virtio,version=9p2000.L,msize=512000,cache=loose,ro",
      { YORE_FORK_MODE: "0" },
    );
    expect(res.status, res.stderr).toBe(0);
    const mounts = readFileSync(mountLog, "utf8").trim().split("\n");
    expect(mounts[0]).toContain("cache=loose,ignoreqv");
    expect(mounts[0]).not.toContain("cache=none");
    expect(mounts[1]).toContain("cache=loose,ro,ignoreqv");
    expect(mounts).toContain(`-t ramfs -o mode=1777 none ${newroot}/tmp`);
    expect(mounts).toContain(`-t ramfs -o mode=0755 none ${newroot}/run`);
    expect(statSync(join(newroot, "run/yore-stage2")).mode & 0o111).toBeGreaterThan(0);
  });
});
