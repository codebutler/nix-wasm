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
    expect(wasmNativeText).toContain("dontRewriteSymlinks=1");
    expect(wasmNativeText).toContain("builtins.readFile ./wasm-native-busybox-compat.sh");

    const e2eText = readFileSync(join(repo, "runtime/demo/node/native-nixpkgs-e2e.mjs"), "utf8");
    expect(e2eText).toContain("let p = import /root/.nix-defexpr/nixpkgs; in");
    expect(e2eText).not.toContain("import /root/.nix-defexpr/nixpkgs {}");
  });
});

describe("wasm-native BusyBox stdenv compat (userspace/wasm-native-busybox-compat.sh)", () => {
  const compatScript = join(repo, "userspace/wasm-native-busybox-compat.sh");
  let tmp;
  let binDir;
  let logFile;
  let lzipLog;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "yore-bb-compat-"));
    binDir = join(tmp, "bin");
    logFile = join(tmp, "calls.log");
    lzipLog = join(tmp, "lzip.log");
    mkdirSync(binDir, { recursive: true });

    for (const tool of ["tar", "stat", "touch", "mv", "cp"]) {
      const p = join(binDir, tool);
      writeFileSync(
        p,
        `#!/bin/sh
if [ "${tool}" = "tar" ]; then
  case " $* " in
    *" - "*) printf '%s:%s|stdin=%s\n' "${tool}" "$*" "$(cat)" >> "${logFile}" ;;
    *) printf '%s:%s\n' "${tool}" "$*" >> "${logFile}" ;;
  esac
else
  printf '%s:%s\n' "${tool}" "$*" >> "${logFile}"
fi
exit 0
`,
      );
      chmodSync(p, 0o755);
    }
    writeFileSync(
      join(binDir, "lzip"),
      `#!/bin/sh
printf 'lzip:%s\n' "$*" >> "${lzipLog}"
printf 'DECOMPRESSED:%s' "$2"
exit 0
`,
    );
    chmodSync(join(binDir, "lzip"), 0o755);
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function runCompat(body) {
    return spawnSync("bash", ["-e", "-c", `source "${compatScript}"\n${body}\n`], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      encoding: "utf8",
    });
  }

  test("tar strips GNU --mode/--warning/--no-same-owner and pipes --lzip / *.tar.lz through lzip", () => {
    const res = runCompat(`
      tar xf /src/hello-2.12.3.tar.gz --mode=+w --warning=no-timestamp
      tar --lzip -xf /src/wget-1.25.0.tar.lz
      tar xf /src/other.tar.lz --mode=+w --no-same-owner
      tar xf - --mode=+w --warning=no-timestamp < /dev/null
    `);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      "tar:xf /src/hello-2.12.3.tar.gz",
      "tar:-xf -|stdin=DECOMPRESSED:/src/wget-1.25.0.tar.lz",
      "tar:xf -|stdin=DECOMPRESSED:/src/other.tar.lz",
      "tar:xf -|stdin=",
    ]);
    expect(readFileSync(lzipLog, "utf8").trim().split("\n")).toEqual([
      "lzip:-dc /src/wget-1.25.0.tar.lz",
      "lzip:-dc /src/other.tar.lz",
    ]);
  });

  test("stat, touch, mv, and cp translate GNU long flags to BusyBox equivalents", () => {
    const res = runCompat(`
      stat --printf "%y" /tmp/a
      stat --printf=%Y /tmp/b
      touch --date "2026-03-18 03:25:39.000000000 +0000" /tmp/a
      touch --date="2026-01-02 12:34:56.123456789 +0000" /tmp/b
      touch --date "2026-01-01" /tmp/c
      mv --no-clobber /tmp/a /tmp/b
      cp -r --preserve=timestamps --reflink=auto -- /tmp/a /tmp/b
    `);
    expect(res.status, res.stderr).toBe(0);
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines).toEqual([
      "stat:-c %y /tmp/a",
      "stat:-c %Y /tmp/b",
      "touch:-d 2026-03-18 03:25:39 /tmp/a",
      "touch:-d 2026-01-02 12:34:56 /tmp/b",
      "touch:-d 2026-01-01 /tmp/c",
      "mv:-n /tmp/a /tmp/b",
      "cp:-r -p --reflink=auto -- /tmp/a /tmp/b",
    ]);
  });

  test("postHook installs BusyBox-safe updateSourceDateEpoch, compressManPages, and auditTmpdir", () => {
    const compatText = readFileSync(compatScript, "utf8");
    // BusyBox find supports POSIX `!`, not GNU `-not`.
    expect(compatText).not.toContain(" -not ");

    // Stub stat to return a deterministic epoch timestamp so updateSourceDateEpoch
    // is tested end-to-end under nixpkgs' exact `set -euo pipefail` mode.
    writeFileSync(
      join(binDir, "stat"),
      `#!/bin/sh
printf '1700000123\n'
exit 0
`,
    );
    chmodSync(join(binDir, "stat"), 0o755);

    const res = runCompat(`
      set -euo pipefail
      eval "$postHook"
      declare -F updateSourceDateEpoch compressManPages auditTmpdir >/dev/null
      mkdir -p "${tmp}/build/src" "${tmp}/pkg/bin"
      printf 'hi\n' > "${tmp}/build/src/a.c"
      command touch -t 202001010000 "${tmp}/build/src/a.c"
      SOURCE_DATE_EPOCH=315532800
      NIX_BUILD_TOP="${tmp}/build"
      updateSourceDateEpoch "${tmp}/build/src"
      echo "EPOCH=$SOURCE_DATE_EPOCH"
      printf '#!/bin/sh\necho ok\n' > "${tmp}/pkg/bin/tool"
      isScript() { [ -f "$1" ]; }
      TMPDIR="${tmp}/build-tmp" auditTmpdir "${tmp}/pkg"
    `);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("EPOCH=1700000123");
    expect(res.stdout).toContain("checking for references to");
  });

  test("preConfigure hook adds wasm32 --build/--host for scalar and array configureFlags and wraps pkg-config --static", () => {
    writeFileSync(
      join(binDir, "pkg-config"),
      `#!/bin/sh
printf 'pkg-config:%s\n' "$*" >> "${logFile}"
exit 0
`,
    );
    chmodSync(join(binDir, "pkg-config"), 0o755);

    const res = runCompat(`
      set -euo pipefail
      # Match nixpkgs setup.sh appendToVar semantics for both scalar and array vars.
      appendToVar() {
        local name="$1"; shift
        if [[ "$(declare -p "$name" 2>/dev/null || true)" == "declare -a"* ]]; then
          eval "$name"'+=("$@")'
        else
          local cur="\${!name-}"
          printf -v "$name" '%s' "\${cur}\${cur:+ }$*"
        fi
      }
      preConfigureHooks=()
      eval "$postHook"
      mkdir -p "${tmp}/work"
      cd "${tmp}/work"
      printf '#!/bin/sh\n# --build=BUILD --host=HOST\n' > ./configure
      NIX_BUILD_TOP="${tmp}/work"

      # Case 1: scalar configureFlags (wget)
      configureFlags="--with-ssl=openssl"
      _wasmNativeConfigureSetup
      echo "SCALAR=$configureFlags"

      # Case 2: array configureFlags (__structuredAttrs = true, hello)
      unset configureFlags
      declare -a configureFlags=()
      _wasmNativeConfigureSetup
      echo "ARRAY=\${configureFlags[*]}"

      # Case 3: pkg-config wrapper injects --static
      pkg-config --libs libidn2
      "$PKG_CONFIG" --libs openssl
    `);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "SCALAR=--with-ssl=openssl --build=wasm32-unknown-linux-musl --host=wasm32-unknown-linux-musl",
    );
    expect(res.stdout).toContain(
      "ARRAY=--build=wasm32-unknown-linux-musl --host=wasm32-unknown-linux-musl",
    );
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      "pkg-config:--static --libs libidn2",
      "pkg-config:--static --libs openssl",
    ]);
  });

  test("mv -t, rmdir --ignore-fail-on-non-empty, and readlink -m shims support multiple-outputs moveToOutput", () => {
    const res = runCompat(`
      set -euo pipefail
      mkdir -p "${tmp}/src/a" "${tmp}/dst"
      printf 'hello\n' > "${tmp}/src/a/file1"
      printf 'world\n' > "${tmp}/src/a/file2"

      # rmdir with trailing --ignore-fail-on-non-empty must succeed on non-empty dir
      rmdir "${tmp}/src/a" --ignore-fail-on-non-empty
      test -d "${tmp}/src/a"

      # mv -t and --target-directory= move the destination to the end for BusyBox mv
      mv -t "${tmp}/dst" "${tmp}/src/a/file1" "${tmp}/src/a/file2"
      mv --target-directory="${tmp}/dst" "${tmp}/src/a/file1"

      # rmdir removes an empty directory cleanly
      rm -f "${tmp}/src/a/file1" "${tmp}/src/a/file2"
      rmdir "${tmp}/src/a"
      test ! -d "${tmp}/src/a"

      # readlink -m canonicalizes non-existent paths with trailing /..
      echo "RL1=$(readlink -m "${tmp}/newout/share/man/..")"
      echo "RL2=$(readlink -m "${tmp}/dst/..")"
    `);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      `mv:${tmp}/src/a/file1 ${tmp}/src/a/file2 ${tmp}/dst`,
      `mv:${tmp}/src/a/file1 ${tmp}/dst`,
    ]);
    const realTmp = spawnSync("/bin/sh", ["-c", `cd "${tmp}" && pwd -P`], {
      encoding: "utf8",
    }).stdout.trim();
    expect(res.stdout).toContain(`RL1=${realTmp}/newout/share`);
    expect(res.stdout).toContain(`RL2=${realTmp}`);
  });
});
