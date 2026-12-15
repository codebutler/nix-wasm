{
  description = "wasm32-linux-musl NOMMU toolchain + Nix, built with Nix (#139/#141)";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  # wl-eyes: a native Wayland client (source-only; built by ./wl-eyes.nix against
  # the wasm32 cross stack). Vendored into ./vendor/wl-eyes so it builds in CI
  # from a fresh checkout (issue #62) — referenced as a repo-relative path literal
  # in outputs, NOT a flake input, since the source lives in this repo's own tree.
  # weston: upstream source for the weston-flowers demo client (built by
  # ./weston-flowers.nix — minimal toytoolkit subset, see that file). Pinned to
  # the 14.0.1 release tarball; flake = false → plain source tree.
  inputs.weston = {
    url = "https://gitlab.freedesktop.org/wayland/weston/-/releases/14.0.1/downloads/weston-14.0.1.tar.xz";
    flake = false;
  };

  outputs = { self, nixpkgs, weston }:
    let
      # Phase 5 (#2): evaluate the whole package set per build host so CI can build
      # on x86_64-linux (fully-cached nixpkgs + Cachix) while local dev stays on
      # aarch64-linux. crossSystem targets wasm32 regardless of the build host, so
      # every derivation below is host-agnostic; `localSystem` is threaded into the
      # cross set (below) so the *native* tool builds match the CI runner.
      packagesFor = system:
        let
          pkgs = import nixpkgs { inherit system; };

      # ---- wasm32-linux-musl NOMMU toolchain, built from stock LLVM 21 -------
      # Build order: compiler-rt has no musl dep, so it comes first; musl links
      # against it.
      compilerRt = import ./toolchain/compiler-rt.nix { inherit pkgs; };
      musl = import ./toolchain/musl.nix { inherit pkgs compilerRt; };
      # #129 Track B: compatibility/intent name for the fork-capable musl.
      # Fork support is now the default, so this is the exact same derivation;
      # forkStdenv consumers retain the explicit name to show that they also
      # asyncify the final program and require the software-MMU+COW runtime.
      muslFork = musl;
      kernelHeaders = import ./toolchain/kernel-headers.nix { inherit pkgs; };
      libcxx = import ./toolchain/libcxx.nix { inherit pkgs musl kernelHeaders compilerRt; };
      sysroot = import ./toolchain/sysroot.nix { inherit pkgs musl kernelHeaders; };
      libffiTrampolines = pkgs.runCommand "wasm-libffi-trampolines.inc" {
        nativeBuildInputs = [ pkgs.python3 ];
      } ''
        python3 ${./patches/libffi/gen-trampolines.py} > $out
      '';

      # ---- kernel-only patched LLVM-21 scope: stock LLVM-21 carrying BOTH the
      # joelseverin wasm-ld GNU linker-script patch (lld) AND the WasmAsmParser
      # MC-layer patch for the kernel's EXPORT_SYMBOL inline-asm (libllvm),
      # rebased onto 21. A LOCAL overrideScope (not a global overlay) so the
      # patched lld links the patched libllvm and the shared cached toolchain is
      # untouched (no rebuild cascade). Consumed only by the kernel build.
      kernelLlvm = import ./toolchain/kernel-llvm.nix { inherit pkgs; };

      # `.#patched-lld` still exposes the linker-script-capable wasm-ld; it now
      # comes from the kernel scope (which also carries the MC patch).
      patchedLld = kernelLlvm.lld;

      # ---- kernel cc/ld toolchain: the patched-scope clang-21 + wasm-ld,
      # carrying pc's fake-llvm argv rewrites. Consumed only by kernel.nix.
      kernelCC = import ./toolchain/kernel-cc.nix { inherit pkgs; llvm = kernelLlvm; };

      # ---- the wasm guest kernel: vmlinux.wasm, built from pinned source with
      # stock clang-21 + the patched wasm-ld. New exec ABI (039e5f3e); does not
      # boot yet (runtime forward-port pending).
      kernelSrc = import ./toolchain/kernel-src.nix { inherit pkgs; };
      kernel = import ./kernel.nix { inherit pkgs kernelCC kernelSrc; };
      # #128 Track A: the CONFIG_MMU=y software-MMU vmlinux (applies patch 0023).
      kernelMmu = import ./kernel.nix { inherit pkgs kernelCC kernelSrc; mmu = true; };
      # #128 A2: demand-paging kernel (VM_LOCKED/populate dropped) for checked userspace.
      kernelMmuA2 = import ./kernel.nix { inherit pkgs kernelCC kernelSrc; mmu = true; a2 = true; };
      # #128 A2 DEBUG: same as kernelMmuA2 + a bounded printk trace of the fault path.
      kernelMmuA2Dbg = import ./kernel.nix { inherit pkgs kernelCC kernelSrc; mmu = true; a2 = true; debugTrace = true; };
      # Worker #7 spawn-corruption investigation: the supported NOMMU kernel +
      # CONFIG_DEBUG_NOMMU_REGIONS/CONFIG_DEBUG_VM. Byte-identical to the
      # internal NOMMU `kernel` derivation except for debug options.
      kernelDebugNommu = import ./kernel.nix { inherit pkgs kernelCC kernelSrc; debugNommu = true; };

      # ---- opt-in ccache variant of the from-source kernel LLVM (CLAUDE.md §
      # ccache). Same derivations as kernelLlvm/kernelCC/kernel except the patched
      # libllvm/lld/clang rebuild routes clang through ccache, turning a from-
      # scratch ~1–2 h LLVM rebuild into a near-cache-hit when iterating on the
      # two LLVM patches. Default builds stay hermetic; build via `.#kernel-ccache`.
      kernelLlvmCcache = import ./toolchain/kernel-llvm.nix { inherit pkgs; useCcache = true; };
      kernelCCcache = import ./toolchain/kernel-cc.nix { inherit pkgs; llvm = kernelLlvmCcache; };
      kernelCcache = import ./kernel.nix { inherit pkgs kernelSrc; kernelCC = kernelCCcache; };

      # ---- the wasm32-linux-musl cross package set (cross.zlib, cross.curl…) --
      cross = import ./wasm-cross.nix {
        inherit nixpkgs sysroot compilerRt libcxx;
        localSystem = system;
        overlays = [ (import ./deps-overlay.nix { inherit kernelHeaders; muslWasm = musl; }) ];
      };

      # The host-crossed bootstrap subset for #173. Unlike the normal cross set,
      # this one exposes real guest Bash/Make outputs. They are seed tools only:
      # their drv hashes remain pinned to the publish host and are substituted
      # before a native build begins in the guest.
      wasmNativeSeedCross = import ./wasm-cross.nix {
        inherit nixpkgs sysroot compilerRt libcxx;
        localSystem = system;
        overlays = [
          (import ./deps-overlay.nix {
            inherit kernelHeaders;
            muslWasm = musl;
            exposeGuestBuildTools = true;
          })
        ];
      };
      wasmNativeSeedBash = forkStdenv.enableForkFor wasmNativeSeedCross.bashNonInteractive;
      wasmNativeSeedMake = forkStdenv.enableForkFor cross.gnumake;
      wasmNativeSeedPerl = forkStdenv.enableForkFor (
        (cross.perl.override { coreutils = wasmBusyboxFork; }).overrideAttrs (o: {
          # perl-cross runs checkfunc d_fork during configurePhase before
          # forkStdenv's preBuild adds --import-undefined, so d_fork probes
          # false and pp_sys.c falls back to non-POSIX do_spawn/do_aspawn.
          # Hint d_fork=define since forkStdenv links muslFork + asyncify.
          configureFlags = (o.configureFlags or [ ]) ++ [ "-Dd_fork=define" ];
        })
      );
      wasmNativeSeedPackages = {
        inherit (cross)
          gettext
          libiconv
          libidn2
          libintl
          libuuid
          lzip
          openssl
          pcre2
          zlib
          ;
        pkg-config = cross.pkg-config-unwrapped;
        perl = wasmNativeSeedPerl;
        nukeReferences = cross.nukeReferences.override {
          perl = wasmNativeSeedPerl;
          shell = wasmNativeSeedBash;
        };
      };
      wasmNativeCC = import ./toolchain/native-bootstrap-cc.nix {
        inherit pkgs guestClang ccSysroot;
        seedBash = wasmNativeSeedBash;
      };

      # #173: a native wasm32 nixpkgs instantiation whose entire stdenv bootstrap
      # closure consists of cross-built guest tools.
      wasmNative = import ./userspace/wasm-native.nix {
        inherit nixpkgs cross;
        seedBash = wasmNativeSeedBash;
        seedMake = wasmNativeSeedMake;
        bootstrapBusybox = wasmBusyboxFork;
        nativeCC = wasmNativeCC;
        seedPackages = wasmNativeSeedPackages;
        overlays = [
          (import ./deps-overlay.nix {
            inherit kernelHeaders libffiTrampolines;
            muslWasm = musl;
          })
        ];
      };
      wasmNativeEvalProbe = wasmNative.stdenv.mkDerivation {
        name = "wasm-native-eval-probe";
        dontUnpack = true;
        installPhase = "mkdir -p $out";
      };
      # Keep the probe drvPath for inspection without retaining its string
      # context: `nix flake check` must evaluate the wasm drv, not try to build
      # the native stdenv probe on the CI host.
      wasmNativeEvalCheck =
        assert wasmNative.stdenv.buildPlatform.system == "wasm32-linux";
        assert wasmNative.stdenv.hostPlatform.system == "wasm32-linux";
        assert wasmNativeEvalProbe.system == "wasm32-linux";
        assert wasmNativeHello.system == "wasm32-linux";
        assert wasmNativeHello.src.system == "wasm32-linux";
        assert wasmNativeWget.system == "wasm32-linux";
        assert wasmNativeWget.src.system == "wasm32-linux";
        assert toString wasmNativeHelloSource == toString wasmNativeHello.src;
        assert toString wasmNativeWgetSource == toString wasmNativeWget.src;
        pkgs.writeText "wasm-native-eval-check" (
          builtins.concatStringsSep "\n" (map builtins.unsafeDiscardStringContext [
            wasmNativeEvalProbe.drvPath
            wasmNativeHello.drvPath
            wasmNativeWget.drvPath
          ]) + "\n"
        );
      wasmNativeHello = wasmNative.hello;
      wasmNativeWget = wasmNative.wget;
      # The CI guest is intentionally offline. Build path-identical fixed-output
      # sources on the host and publish them in the local cache; the actual
      # hello/wget derivations remain absent and must compile in-guest.
      hostFetchNativeSource = src: pkgs.fetchurl {
        inherit (src) name url hash;
      };
      wasmNativeHelloSource = hostFetchNativeSource wasmNativeHello.src;
      wasmNativeWgetSource = hostFetchNativeSource wasmNativeWget.src;

      # #129 Track B: the reusable fork-enabled cross-stdenv adapter. Links
      # muslFork's libc.a first (so the asyncify-seam _Fork wins) + runs
      # wasm-opt --asyncify over the final link. A package opts into real fork by
      # building through forkStdenv.enableForkFor. (Build-verified via muslFork
      # here; a real fork BOOT also needs the kernel dup_mmap+COW path + the
      # engine child-in-shared-arena wiring — see the Track B status doc.)
      forkStdenv = import ./toolchain/wasm-fork-stdenv.nix { inherit pkgs cross muslFork; };
      # D-Bus links fork() even when launched --nofork: its service activation
      # and daemonization paths are in the final executable. Use the existing
      # fork/Asyncify adapter, which instruments and audits that import.
      guestDbus = forkStdenv.enableForkFor cross.dbus;
      # #129: the per-source asyncify builder (the PR #20-proven seam shape) —
      # cross cc + muslFork's libc.a first + host wasm-opt --asyncify with
      # capture_stack as the sole unwind import. Used for the fork acceptance
      # programs; real packages go through forkStdenv.
      asyncifyCc = import ./userspace/asyncify-cc.nix {
        inherit pkgs cross muslFork;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };
      # The real-fork PID-1 for the MMU fork smoke (#129): fork() + waitpid +
      # COW witness divergence, booted by runtime/demo/node/fork-smoke.mjs under
      # .#kernel-mmu-a2 (patch 0026) after CHECKED softmmu instrumentation.
      forkInit = asyncifyCc {
        name = "fork-init";
        src = ./userspace/fork-init.c;
        forkSeam = true;
      };
      # #131/#129: fork + EXEC + wait — the capstone primitive (what busybox init
      # does). forkExecInit (asyncify seam) fork()s, the child execve()s
      # execChild (a raw fresh image), the parent waitpid()s. Both instrumented
      # at load by the engine; booted by runtime/demo/node/fork-exec-smoke.mjs.
      execChild = import ./userspace/exec-child.nix { inherit cross; };
      forkExecInit = asyncifyCc {
        name = "fork-exec-init";
        src = ./userspace/fork-exec-init.c;
        forkSeam = true;
      };
      # #131 diagnosis: the exec'd-task-forks path (a fork+exec'd task that
      # itself fork()s + waits — what busybox sh does, and the one path the
      # fork-exec gate never covered). Both are asyncify-seam programs.
      grandforkInit = asyncifyCc {
        name = "grandfork-init";
        src = ./userspace/grandfork-init.c;
        forkSeam = true;
      };
      grandforkChild = asyncifyCc {
        name = "grandfork-child";
        src = ./userspace/grandfork-child.c;
        forkSeam = true;
      };
      # deepfork-init (#131 diagnosis): fork()+wait() from a DEEP call stack, then
      # return all the way back up. Isolates stack-depth-at-fork as the variable
      # (grandfork forks from a shallow main and passes; busybox sh forks deep).
      deepforkInit = asyncifyCc {
        name = "deepfork-init";
        src = ./userspace/deepfork-init.c;
        forkSeam = true;
      };
      # The exec'd+deep cell: an init fork+execs deepfork-child, which forks from
      # a DEEP stack. Isolates whether exec'd-task + deep-fork is the busybox trigger.
      deepforkChild = asyncifyCc {
        name = "deepfork-child";
        src = ./userspace/deepfork-child.c;
        forkSeam = true;
      };
      deepforkExecInit = asyncifyCc {
        name = "deepfork-exec-init";
        src = ./userspace/deepfork-exec-init.c;
        forkSeam = true;
      };
      # The MINIMAL repro of the busybox shell-fork failure (task #5): the same
      # exec'd+deep fork+wait, PLUS a SIGCHLD handler (hush's HUSH_FAST ingredient).
      deepforkSigChild = asyncifyCc {
        name = "deepfork-sig-child";
        src = ./userspace/deepfork-sig-child.c;
        forkSeam = true;
      };

      # ---- the guest busybox: 1.36.1 + the harness wasm-arch/clone-spawn patch,
      # built with kernelCC over the musl sysroot. THE fix for in-guest spawn —
      # stock cross.busybox forks/vforks (impossible on the wasm NOMMU clone-with-
      # fn model); this one clones-with-a-fn. Replaces cross.busybox everywhere
      # the guest runs it (system profile + initramfs).
      wasmBusyboxKernelHeaders = import ./userspace/busybox-kernel-headers.nix {
        inherit pkgs kernelHeaders;
      };
      wasmBusybox = import ./userspace/busybox.nix {
        inherit pkgs cross;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };
      # #131 slice 1: the REAL-FORK busybox — stock fork()+exec (CONFIG_NOMMU=n),
      # muslFork seam + whole-module asyncify, no clone-spawn hack. Boots as init
      # on .#kernel-mmu-a2 for a genuine multi-process system. See busybox-fork.nix.
      wasmBusyboxFork = import ./userspace/busybox-fork.nix {
        inherit pkgs cross muslFork;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };
      # busybox ASH — the autoconf-capable guest shell (forkshell, NOMMU
      # fork-without-exec via the guest cb adapter). See CLAUDE.md (Architecture)
      # + the userspace/ash.nix postPatch comments.
      wasmAsh = import ./userspace/ash.nix {
        inherit pkgs cross;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };

      # Wayland Phase 1 (1b M3): the /dev/wl0 userspace round-trip self-test.
      wasmWlTest = import ./userspace/wltest.nix {
        inherit pkgs cross;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };

      # #11 items 2/3 parity-plan close-out (item 5 needs a real compositor
      # boot, not covered here — see runtime/demo/node/wl-shm-mmu-smoke.mjs's
      # own header): a userspace test binary that drives virtio_wl's
      # NEW_ALLOC/anon-inode/SEND-fds wl_shm path so that smoke can run it (as
      # an ordinary child of the fork busybox shell, not PID-1 — a fatal
      # signal in the mmap content step must kill only this process) on
      # .#kernel-mmu-a2 and assert the host device model's per-vfd resolution
      # bit-exact. See userspace/wl-shm-test.c.
      wasmWlShmTest = import ./userspace/wl-shm-test.nix {
        inherit pkgs cross;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };

      # Wayland Phase 1 (1d M2): the STOCK-libwayland registry-handshake client —
      # the Phase 1 deliverable. Links the cross libwayland-client and runs the
      # canonical wl_display_connect → get_registry → roundtrip → enumerate
      # globals flow THROUGH Sommelier --parent, end-to-end across the transport.
      wasmWlHandshake = import ./userspace/wlhandshake.nix {
        inherit pkgs cross;
      };

      # Task 2 (Sommelier/virtwl de-risk B): in-process libwayland-SERVER libffi
      # dispatch proof. Drives a custom test_ffi protocol request over a
      # socketpair, asserting the server handler fires via wl_closure_invoke →
      # ffi_call through our raw wasm FFI backend. SERVER-side ffi_call is new
      # vs wlhandshake (client-side only). See userspace/wl-server-ffi.c.
      wlServerFfi = import ./userspace/wl-server-ffi.nix {
        inherit pkgs cross;
      };

      # Task 8 (Sommelier/virtwl): Sommelier cross-compiled to wasm32-nommu.
      # The guest-side Wayland compositor shim: bridges wl_shm Wayland clients to
      # the host compositor via /dev/wl0 (virtwl). posix-spawn patch applied;
      # dmabuf/GPU paths are link-only (gbm shim + libdrm abort stubs). No glib →
      # no fpcast-emu needed. Baked into the initramfs as /bin/sommelier.
      sommelier = import ./userspace/sommelier.nix {
        inherit pkgs cross;
      };

      # Task 10 (leak regression, issue #7): wl-pool-churn — creates and destroys
      # N wl_shm_pools through Sommelier/virtwl, asserting guest MemFree stays
      # bounded (no kernel-side shm leak per pool). Sommelier issues
      # VIRTWL_IOCTL_CLOSE on destroy so pools are reclaimed by the kernel.
      wlPoolChurn = import ./userspace/wl-pool-churn.nix {
        inherit pkgs cross;
      };

      # Wayland Phase 2 (2c): wl-eyes — the first end-user Wayland app. Links the
      # cross libwayland-client + libffi (raw backend) + wayland-protocols
      # (xdg-shell), generates the xdg-shell glue with the BUILD-host
      # wayland-scanner, and rasterizes two pointer-tracking eyes into a wl_shm
      # pool. Baked into the initramfs as /bin/wl-eyes. See wl-eyes.nix.
      wlEyes = import ./wl-eyes.nix {
        inherit cross;
        wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols;
        libffi = cross.libffi;
        src = ./vendor/wl-eyes;
      };

      # Wayland Phase 4f: wl-anim — a minimal SELF-ANIMATING client (wl_shm +
      # xdg-shell + a frame-callback loop). Proves the steady-state render cycle
      # self-sustains on host self-wake alone (weston-flowers is static and
      # can't). Baked into the initramfs as /bin/wl-anim. See userspace/wl-anim.*.
      wlAnim = import ./userspace/wl-anim.nix {
        inherit cross;
        wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols;
        libffi = cross.libffi;
      };

      # M0 (galculator): wl-input-probe — wl_seat/pointer/keyboard event logger.
      # Manual proof that browser input reaches a guest client through Greenfield.
      wlInputProbe = import ./userspace/wl-input-probe.nix {
        inherit cross;
        wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols;
        libffi = cross.libffi;
      };

      # M1 (galculator): libffi-selftest — in-guest unit test for the raw wasm
      # FFI backend's f32/f64/i64 by-value argument support.
      libffiSelftest = import ./userspace/libffi-selftest.nix {
        inherit cross;
        libffi = cross.libffi;
      };

      # Regression test for detached-thread exit on wasm (the __unmapself/CRTJMP
      # SIGILL fixed by patches/musl/0008). See userspace/pthread-exit-test.c.
      pthreadExitTest = import ./userspace/pthread-exit-test.nix {
        inherit cross;
      };

      # #131: serialized-threading regression in both profiles. MMU selects WAL;
      # NOMMU uses truncate journaling because SQLite's WAL-index shared-memory
      # protocol still returns SQLITE_IOERR on that kernel even on direct ramfs.
      sqliteWalTest = import ./userspace/sqlite-wal-test.nix {
        inherit cross;
        sqlite = cross.sqlite;
      };
      sqliteRollbackTest = import ./userspace/sqlite-wal-test.nix {
        inherit cross;
        sqlite = cross.sqlite;
        expectWal = false;
      };

      # Regression test for async SIGALRM / setitimer(ITIMER_REAL) delivery on
      # the wasm/NOMMU guest (issue #35). See userspace/sigalrm-test.c.
      # mmu-init — minimal instrumented PID-1 for the software-MMU smoke (#128).
      mmuInit = import ./userspace/mmu-init.nix {
        inherit cross;
      };

      # #128 A2: demand-paging PID-1 (checked-instrumented by the A2 smoke).
      mmuInitA2 = import ./userspace/mmu-init-a2.nix {
        inherit cross;
      };

      sigalrmTest = import ./userspace/sigalrm-test.nix {
        inherit cross;
      };

      # Diagnostic reproducer for issue #35's `timeout 2 sleep 10` hang reduced
      # to standalone C: cross-process kill() waking a syscall-blocked task
      # (no busybox, no networking). See userspace/kill-wake-test.c.
      # #179: an unsupported guest image (a real program minus the __get_tls_base
      # export the software-MMU pass requires) + its conforming twin, so the boot
      # smoke can prove a host-rejected exec kills only that task, not the kernel.
      execRejectTest = import ./userspace/exec-reject-test.nix { inherit pkgs cross; };
      killWakeTest = import ./userspace/kill-wake-test.nix {
        inherit cross;
      };

      # 2026-08-05 MMU ship-plan Phase-1 precondition (toolchain half): a
      # minimal real autoconf'd C project, built with NATIVE autoconf only
      # (no cross toolchain involved) — staged into the software-MMU/
      # real-fork guest by autotools-fork-smoke.mjs to run a genuine
      # `./configure && make && ./prog` against the in-guest cc/make.
      autotoolsFixture = import ./userspace/autotools-fixture.nix { inherit pkgs; };
      # HARD GATE (flipped from the P2-1 on-demand check once
      # patches/busybox/0009+0010 landed in this same change, see the file's
      # own header): a native busybox carrying just those two hush fixes runs
      # the fixture's real generated `./configure && make && ./prog` to
      # completion. Wired into nix-wasm.yml's MMU artifacts-assembly step
      # alongside `.#autotools-fixture` — a plain `nix build`, so its failure
      # fails the job.
      autotoolsFixtureHushCheck = import ./userspace/autotools-fixture-hush-check.nix {
        inherit pkgs;
        fixture = autotoolsFixture;
      };

      # Reduced reproducer for the posix_spawn() parent-static-memory
      # corruption found while debugging Xvfb's xkbcomp spawn (worker #6,
      # xchat-irc-setup epic): a large patterned static array + a same-size
      # heap buffer, posix_spawn() a trivial self-exec'd child, rescan both
      # after waitpid. See userspace/spawn-canary-test.c.
      spawnCanaryTest = import ./userspace/spawn-canary-test.nix {
        inherit cross;
      };

      # Diagnostic-only variant (worker #7, third shift) of round 5's threaded
      # canary (spawn-canary-test.c): swaps the busy-compute+sched_yield()
      # loop for a usleep()-based one, everything else identical. Isolates
      # "a busy-compute loop starves the scheduler" (round 5's actual finding
      # — see spawn-canary-test.c's round-5 doc comment) from "any live
      # secondary thread breaks posix_spawn" (ruled out: this variant runs
      # completely clean). Not wired into initramfsExtraBins — a standalone
      # regression/repro tool for the scheduler-starvation finding, not part
      # of the gating boot-smoke.
      spawnCanaryTestDiagSleep = cross.stdenv.mkDerivation {
        pname = "spawn-canary-test-diag-sleep";
        version = "0.1.0";
        dontUnpack = true;
        dontConfigure = true;
        buildPhase = ''
          runHook preBuild
          $CC -O2 -pthread -DSPAWN_CANARY_MB=16 -DDIAG_SLEEP_LOOP=1 \
            ${./userspace/spawn-canary-test.c} -o spawn-canary-test-diag-sleep
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          install -Dm755 spawn-canary-test-diag-sleep $out/bin/spawn-canary-test-diag-sleep
          runHook postInstall
        '';
      };

      # Faithful no-network reproducer for issue #75 (busybox FANCY `ping` sends
      # one packet then hangs): a one-shot SIGALRM handler (installed via signal()
      # = SA_RESTART) re-armed from inside itself, with an async echo-host thread —
      # exercises the SA_RESTART syscall-restart path the fix repairs. See
      # userspace/ping-pace-test.c.
      pingPaceTest = import ./userspace/ping-pace-test.nix {
        inherit cross;
      };

      # #75 localizer (argv-selected cases): control / restart / xcpu / repro /
      # transparent — isolates the SA_RESTART bug and proves the restart is
      # transparent (returns data, not -EINTR). See userspace/ping-pace-probe.c.
      pingPaceProbe = import ./userspace/ping-pace-probe.nix {
        inherit cross;
      };

      # Guest-side agent for pc's /Ctl desktop-control bridge over AF_VSOCK
      # (issue #60 Phase 2 / nix-wasm#10 option 3): a tiny CLI that connects to
      # VMADDR_CID_HOST:1024 and speaks the length-prefixed open/notify/clipget/
      # clipset protocol — the standard-socket replacement for the bespoke 9P
      # `/Ctl` mount. Baked into the initramfs as /bin/yorectl. See userspace/yorectl.c.
      yorectlAgent = import ./userspace/yorectl.nix {
        inherit cross;
      };

      # In-guest ALSA playback test for the virtio-snd sound card (issue #145):
      # plays a deterministic 440Hz sine through the real alsa-lib path
      # (snd_pcm_open/set_params/writei/drain); the host smoke
      # (runtime/demo/node/snd-smoke.mjs) asserts the device model received the
      # exact samples. Baked into the initramfs as /bin/alsa-tone, with
      # alsa-lib's share/alsa config tree at /usr/share/alsa (extraShare).
      alsaTone = import ./userspace/alsa-tone.nix {
        inherit cross;
      };

      # Guest-side read-only 9P2000.L rootfs server for pc's /Linux mount
      # (pc#472): connects OUT to VMADDR_CID_HOST:1025 (the same reverse-
      # connection trick as yorectl) and serves the live guest filesystem; pc
      # mounts it at /Linux and the tray launcher reads .desktop entries off
      # it. Never serves /mnt/yore (host↔guest mount recursion guard). Baked
      # into the initramfs as /bin/ninepd; started from inittab (init.nix).
      ninepdDaemon = import ./userspace/ninepd.nix {
        inherit cross;
      };
      x11TrayBridge = import ./userspace/x11-tray-bridge.nix {
        inherit cross;
      };
      x11AttentionFixture = import ./userspace/x11-attention-fixture.nix {
        inherit cross;
      };
      guestStatusNotifier = import ./userspace/guest-status-notifier.nix {
        inherit cross;
      };
      guestDesktopFixture = import ./userspace/guest-desktop-fixture.nix {
        inherit cross;
      };

      # The first-boot seed installer copies roughly a GiB from squashfs to the
      # state disk. Bound that copy's page-cache footprint on the 2 GiB NOMMU
      # guest with per-file POSIX_FADV_DONTNEED, not global drop_caches writes.
      seedCacheRelease = import ./userspace/seed-cache-release.nix {
        inherit cross;
      };

      # Diagnostic for the GTK render heap-corruption crash: does --fpcast-emu
      # dispatch rodata (static const) fn pointers correctly? See
      # userspace/fpcast-vtable-test.c.
      fpcastVtableTest = import ./userspace/fpcast-vtable-test.nix {
        inherit cross;
      };

      # M3a (galculator): glib-selftest — in-guest gobject proof. Round-trips a
      # GObject and emits a `double` signal through gobject's GENERIC (libffi)
      # marshaller (g_cclosure_marshal_generic → ffi_call) — the first real exercise
      # of the M1 raw wasm FFI backend's f64 path under gobject. See
      # userspace/glib-selftest.*.
      glibSelftest = import ./userspace/glib-selftest.nix {
        inherit cross;
        glib = cross.glib;
        libffi = cross.libffi;
        pcre2 = cross.pcre2;
        zlib = cross.zlib;
      };

      # M3a (galculator): pango-text — the pango-layout render proof (the GTK text
      # path). PangoLayout on a pangocairo context → cairo image surface, asserting
      # non-white pixels (--selftest). Exercises pango→fontconfig→cairo-ft end-to-end
      # and shares the gobject --fpcast-emu seam. See userspace/pango-text.*.
      pangoText = import ./userspace/pango-text.nix {
        inherit cross;
        pango = cross.pango; cairo = cross.cairo; glib = cross.glib;
        harfbuzz = cross.harfbuzz; fontconfig = cross.fontconfig; freetype = cross.freetype;
        fribidi = cross.fribidi; pcre2 = cross.pcre2; zlib = cross.zlib;
        libffi = cross.libffi; pixman = cross.pixman;
      };

      # M3b (galculator): gtk-hello — the GTK3 hello-window proof. gtk_init +
      # GtkWindow + GtkLabel. --selftest is the headless CI gate (init + widget tree,
      # compositor-independent); default maps a real wayland window for the manual
      # browser check. gtk is gobject → fn-pointer casts, so the linked binary goes
      # through the SHARED --fpcast-emu seam. See userspace/gtk-hello.*.
      gtkHello = import ./userspace/gtk-hello.nix {
        inherit cross;
        gtk3 = cross.gtk3; glib = cross.glib; pango = cross.pango; cairo = cross.cairo;
        gdk-pixbuf = cross.gdk-pixbuf; atk = cross.atk; libepoxy = cross.libepoxy;
        harfbuzz = cross.harfbuzz; fontconfig = cross.fontconfig; freetype = cross.freetype;
        fribidi = cross.fribidi; pixman = cross.pixman; wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols; libxkbcommon = cross.libxkbcommon;
        libffi = cross.libffi; zlib = cross.zlib;
      };

      # M-X4 (XChat/X11 epic): gtk2-hello — the GTK2 hello-window proof, the
      # last structural layer before XChat itself (M-X5). gtk_init + GtkWindow
      # + GtkLabel via GTK2's X11 backend. --selftest is the headless CI gate
      # (display-free, mirroring gtk-hello's posture); the visual check is a
      # real Xvfb+xwd headless screenshot (runtime/demo/node/gtk2-x11-smoke.mjs)
      # — something GTK3's wayland-only build never had, since Xvfb needs no
      # compositor. See userspace/gtk2-hello.* + deps-overlay.nix's "GTK2
      # cross-build" section.
      gtk2Hello = import ./userspace/gtk2-hello.nix {
        inherit cross;
        gtk2 = cross.gtk2; glib = cross.glib; pango = cross.pango; cairo = cross.cairo;
        gdk-pixbuf = cross.gdk-pixbuf; atk = cross.atk; fontconfig = cross.fontconfig;
        freetype = cross.freetype; fribidi = cross.fribidi; pixman = cross.pixman;
        libffi = cross.libffi; zlib = cross.zlib;
      };

      # gtk2-hello is a statically linked acceptance probe. Its final wasm still
      # contains dead build-time store strings from pkg-config/static archives;
      # closureInfo followed those strings through GTK2's -dev graph into native
      # Python and ~80 other build-only paths, costing hundreds of MiB on the
      # installed ext2 seed. The probe has no runtime store-path data dependency,
      # so publish the same binary with references scrubbed (the already-proven
      # nixWasmClean pattern below). Both headless and live-X smokes execute this
      # exact cleaned copy through the system profile.
      gtk2HelloClean = pkgs.runCommand "gtk2-hello-runtime"
        { nativeBuildInputs = [ pkgs.nukeReferences ]; }
        ''
          mkdir -p $out/bin
          cp ${gtk2Hello}/bin/gtk2-hello $out/bin/gtk2-hello
          chmod u+w $out/bin/gtk2-hello
          nuke-refs $out/bin/gtk2-hello
        '';

      # #33: gtk3-widget-factory — the headline GTK3 app. GTK's own widget showcase,
      # built standalone against the cross gtk3. Proves GtkBuilder signal autoconnect
      # on the static guest via gtk_builder_add_callback_symbol (no GModule). --selftest
      # is the display-free headless gate; the full window is a manual browser check.
      # See userspace/widget-factory.nix + patches/widget-factory/ + issue #33.
      widgetFactory = import ./userspace/widget-factory.nix {
        inherit cross;
        gtk3 = cross.gtk3; glib = cross.glib; pango = cross.pango; cairo = cross.cairo;
        gdk-pixbuf = cross.gdk-pixbuf; atk = cross.atk; libepoxy = cross.libepoxy;
        harfbuzz = cross.harfbuzz; fontconfig = cross.fontconfig; freetype = cross.freetype;
        fribidi = cross.fribidi; pixman = cross.pixman; wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols; libxkbcommon = cross.libxkbcommon;
        libffi = cross.libffi; zlib = cross.zlib;
      };

      # gtk3-demo — GTK's own demo browser, the first REAL (non-showcase) GTK3 app
      # on the guest. A full GtkApplication whose main window wires every signal in
      # C with g_signal_connect and never calls gtk_builder_connect_signals, so
      # (unlike galculator) it has NO GModule dependency. Built standalone against
      # the cross gtk3, reproducing demos/gtk-demo/meson.build by hand (geninclude
      # → demos.h, glib-compile-resources, $CC over every demo .c, --fpcast-emu).
      # --selftest is the display-free headless gate; the full window is a manual
      # browser check. See userspace/gtk-demo.nix + patches/gtk-demo/.
      gtkDemo = import ./userspace/gtk-demo.nix {
        inherit cross;
        gtk3 = cross.gtk3; glib = cross.glib; pango = cross.pango; cairo = cross.cairo;
        gdk-pixbuf = cross.gdk-pixbuf; atk = cross.atk; libepoxy = cross.libepoxy;
        harfbuzz = cross.harfbuzz; fontconfig = cross.fontconfig; freetype = cross.freetype;
        fribidi = cross.fribidi; pixman = cross.pixman; wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols; libxkbcommon = cross.libxkbcommon;
        libffi = cross.libffi; zlib = cross.zlib;
      };

      # M2 (text stack): wl-text — the end-to-end text-rendering proof. Resolves a
      # font via fontconfig, shapes with harfbuzz, rasterizes with cairo-ft, and
      # (--selftest) asserts on stdout — the M2 integration gate. Default mode
      # blits the same render into a wl_shm window. See userspace/wl-text.*.
      wlText = import ./userspace/wl-text.nix {
        inherit cross;
        cairo = cross.cairo; fontconfig = cross.fontconfig; harfbuzz = cross.harfbuzz;
        freetype = cross.freetype; pixman = cross.pixman; zlib = cross.zlib;
        wayland = cross.wayland; wayland-protocols = cross.wayland-protocols;
        libffi = cross.libffi;
      };

      # Wayland Phase 2 (4b): weston-flowers — the REAL upstream weston demo
      # client, cross-built from a minimal cairo-toytoolkit subset (flower.c +
      # window.c + shared/*). The first cairo-backed Wayland client on the stack.
      # Links the image-surface-only cross cairo (4b M1) + pixman + zlib +
      # wayland-client/cursor + xkbcommon. Baked into the initramfs as
      # /bin/weston-flowers. See weston-flowers.nix.
      westonFlowers = import ./weston-flowers.nix {
        inherit cross;
        cairo = cross.cairo;
        pixman = cross.pixman;
        zlib = cross.zlib;
        wayland = cross.wayland;
        wayland-protocols = cross.wayland-protocols;
        libxkbcommon = cross.libxkbcommon;
        libffi = cross.libffi;
        src = weston;
      };

      # M-X1 (XChat/X11 epic): xorg-server, configured down to Xvfb only. See
      # deps-overlay.nix's "xorg-server (Xvfb)" section for the full mesonFlags/
      # buildInputs/patches rationale. `nix build .#xserver` → $out/bin/Xvfb.
      xserver = cross.xorg-server;

      # M-X1's probe (XChat/X11 epic): x11-probe — the minimal libxcb client
      # proof against the Xvfb built above. See userspace/x11-probe.*.
      x11Probe = import ./userspace/x11-probe.nix {
        inherit cross;
      };

      # M-X2 (XChat/X11 epic): the first real X clients against Xvfb —
      # xeyes (Xlib/Xt/Xmu toolkit client), xwd (root-window dump — the
      # pixel-proof source for x11-apps-smoke.mjs), xdpyinfo (server-info
      # query). See deps-overlay.nix's "xeyes / xwd / xdpyinfo" section.
      xeyesApp = cross.xeyes;
      xwdApp = cross.xwd;
      xdpyinfoApp = cross.xdpyinfo;

      # M-X3 (XChat/X11 epic): Xwayland 24.1.12 — a SEPARATE upstream release
      # from the xorg-server 21.1.23 tarball above (see deps-overlay.nix's
      # "Xwayland" section for the full mesonFlags/buildInputs/patches
      # rationale). `nix build .#xwayland` → $out/bin/Xwayland. Ships via
      # environment.systemPackages (extraSystemPackages below), NOT initramfs
      # extraBins — Sommelier's own mesonFlags bake in the absolute
      # `${xwayland}/bin/Xwayland` store path it posix_spawns (see
      # userspace/sommelier.nix), so that path only resolves on the guest if
      # something in systemPackages' closure references it — same
      # store-path-reference reasoning as xserver/xkbcomp above.
      xwaylandApp = cross.xwayland;

      # ---- Phase 3 Stage B: cc-sysroot (a store DIR of musl + LLVM-21 builtin
      # headers + compiler-rt builtins + libc++) — the runtime sysroot the guest
      # clang/clang++ config files reference (#3), served read-only over 9P in the
      # /nix closure. Defined BEFORE guestClang because guest-clang.nix now installs
      # those config files (only deps are musl/compilerRt/libcxx → no cycle).
      ccSysroot = import ./toolchain/cc-sysroot.nix { inherit pkgs musl compilerRt libcxx; };

      # ---- Phase 3: the in-guest compiler (clang.wasm + wasm-ld.wasm), LLVM-21
      # clang+lld cross-built to wasm32 against the nix musl sysroot + libc++. It
      # also ships clang.cfg/clang++.cfg so bare `clang`/`clang++` are complete
      # wasm32-NOMMU drivers (#3).
      guestClang = import ./toolchain/guest-clang.nix {
        inherit pkgs musl libcxx compilerRt ccSysroot;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };
      # Opt-in ccache variant (CLAUDE.md § ccache): same derivation, clang routed
      # through ccache so a rebuild after a flag/patch tweak reuses object files.
      # Build via `.#guest-clang-ccache`; the default `.#guest-clang` stays hermetic.
      guestClangCcache = import ./toolchain/guest-clang.nix {
        inherit pkgs musl libcxx compilerRt ccSysroot;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
        useCcache = true;
      };

      # ---- the in-guest `cc`/`c++` drivers — thin aliases over the self-configuring
      # guest clang/clang++ (#3). Kept as the guest-cc/guest-cxx packages so the
      # install catalog names are unchanged (`nix-env -iA guest-cc`).
      guestCc = import ./toolchain/guest-cc.nix { inherit pkgs guestClang ccSysroot; };
      guestCxx = import ./toolchain/guest-cxx.nix { inherit pkgs guestClang ccSysroot; };

      # ---- in-guest `make` (pdpmake → wasm32). Works unpatched: it spawns recipes
      # via system()→posix_spawn→clone(CLONE_VFORK), the only NOMMU spawn mode.
      makeWasm = import ./toolchain/make.nix {
        inherit pkgs musl compilerRt;
        busyboxKernelHeaders = wasmBusyboxKernelHeaders;
      };

      # dltest (#126 Track C / #130): in-guest dlopen/dlsym acceptance — the
      # plain (raw-signature) and dynsym+fpcast (canonical-thunk) dl paths, over
      # musl patch 0009 + the runtime/dylink.js loader. In systemPackages (via
      # extraSystemPackages) so its side-module store paths ride the served
      # closure; also in extraBins for the /bin shortcut.
      wasmDltest = import ./userspace/dltest.nix { inherit cross; };

      # ---- the app/X11 package set: SHARED between BOTH guest profiles ------
      # (NOMMU `wasmSystem`, fork `wasmSystemFork`), one let-binding, 2026-08-13.
      # History: commit 2327bc8 (2026-08-05) added this set to `wasmSystem`'s
      # extraSystemPackages but left `wasmSystemFork`'s at just `[ wasmDltest ]`
      # — the SECOND fork/NOMMU package-list drift in this repo (the first was
      # the wasmAsh `toolchain` entry, fixed earlier in this same change; see
      # wasmSystemFork below). Consequence, diagnosed + reproduced in the
      # harness: the fork guest's `xwaylandLine` inittab respawn entry
      # (userspace/init.nix) runs `sommelier -X` on every /dev/wl0-present
      # cycle; Sommelier's compiled-in Xwayland store path
      # (`-Dxwayland_path=${xwayland}/bin/Xwayland`, userspace/sommelier.nix)
      # only resolves on the guest if something in environment.systemPackages'
      # closure references it (Xwayland ships via systemPackages, never
      # initramfs — see xwaylandApp's comment below), and on the fork guest
      # nothing did — so every respawn hit posix_spawn ENOENT, Sommelier's own
      # `sl_spawn_xwayland` assert(false)'d, SIGABRT, and the wrapping hush
      # printed "Aborted" to the console forever (init respawns after 5s).
      # None of these packages are process-model-specific (no fork/vfork/
      # exec use of their own — they're passive Xvfb/X11-client/GTK2-test
      # binaries built by the same crossSystem regardless of profile), so
      # unifying is correct and not merely convenient; no member is
      # deliberately profile-only.
      #   M-X1 (XChat/X11 epic): xorg-server (Xvfb) + its x11-probe client
      #   proof. systemPackages, not initramfs extraBins — Xvfb's mesonFlags
      #   bake in absolute store paths for xkbcomp (spawned at runtime to
      #   compile the XKB keymap) and xkeyboard-config's XKB data tree; those
      #   derivations only enter the served squashfs closure if something in
      #   environment.systemPackages' closure references them, exactly like
      #   galculator/l3afpad's baked share-dir paths above.
      #   M-X2: the first real X clients — xeyes/xwd/xdpyinfo — same
      #   systemPackages-not-extraBins reasoning (they're PATH-looked-up by
      #   x11-apps-smoke.mjs from /run/current-system/sw/bin).
      #   M-X3: Xwayland — systemPackages so its store path (and xkbcomp/
      #   xkeyboard-config/etc closure) actually rides the served squashfs;
      #   see xwaylandApp's comment below and userspace/sommelier.nix's
      #   `-Dxwayland_path=` mesonFlag, which bakes the exact matching path
      #   into Sommelier's own binary.
      #   M-X4: gtk2Hello moved OFF initramfsExtraBins to here. The initramfs
      #   is UNEVICTABLE tmpfs, so a big statically-linked GTK2 binary sitting
      #   in it permanently costs guest RAM -- the gcalctool tmpfs lesson. It
      #   pushed unevictable to ~270 MB, and the in-guest `nix` substitution
      #   of the 57 MB guest-clang then died on a page-allocation failure
      #   ("4352896 from process 137 (nix) failed"), which nix surfaces as
      #   the misleading "no substituter that can build it" -- see nix system
      #   smoke (core). Every gtk2 smoke boots nix:true, so the squashfs copy
      #   is on PATH and is evictable.
      sharedAppPackages = [ wasmDltest xserver x11Probe xeyesApp xwdApp xdpyinfoApp xwaylandApp gtk2HelloClean ];

      # ---- curated NixOS-module eval -> guest /etc (Approach B) --------------
      wasmSystem = import ./userspace/system.nix {
        inherit nixpkgs cross; busybox = wasmBusybox;
        # NOMMU must not ship capture_stack-importing binaries: guestDbus is
        # built through forkStdenv.enableForkFor (D-Bus links fork() via
        # libdbus-1), so omit it from the NOMMU profile and ship it on the
        # default MMU/fork system only.
        dbusPackage = null;
        # Base system keeps only nix + ash; the compiler toolchain (clang, cc,
        # c++, make) lives in .#wasm-binary-cache and is installed on demand via
        # `nix-env -iA guest-cc`. Removing it here shrinks the squashfs by ~89 MB.
        toolchain = [ nixWasmClean wasmAsh ];
        nixPackage = nixWasmClean;
        extraSystemPackages = [ wasmYoreSystem x11TrayBridge x11AttentionFixture guestStatusNotifier guestDesktopFixture ] ++ sharedAppPackages;
        useSQLiteWAL = false;
      };
      wasmPasswd = import ./userspace/passwd.nix {
        lib = cross.lib; pkgs = cross; config = wasmSystem.config;
      };

      # ---- generated inittab (profile-absolute paths) + activation script ----
      wasmInittab = import ./userspace/init.nix { lib = cross.lib; pkgs = cross; };
      wasmInittabNommu = import ./userspace/init.nix { lib = cross.lib; pkgs = cross; enableDbus = false; };
      wasmActivate = import ./userspace/activate.nix { pkgs = cross; };
      wasmYoreBootloader = import ./userspace/yore-bootloader.nix { pkgs = cross; };
      wasmYoreSystem = import ./userspace/yore-system.nix { pkgs = cross; };

      # #177 G6: stamp ENGINE_ABI into the system boot manifest (same parse as
      # linux-image.nix) so the host refuses a generation whose kernel ABI
      # does not match the vendored engine.
      bootAbiPattern = "[[:space:]]*export const ENGINE_ABI = ([0-9]+);[[:space:]]*";
      bootAbiLine = pkgs.lib.findFirst (l: builtins.match bootAbiPattern l != null) null
        (pkgs.lib.splitString "\n" (builtins.readFile ./runtime/abi.js));
      bootAbiMatch = if bootAbiLine == null then null else builtins.match bootAbiPattern bootAbiLine;
      bootKernelAbi = pkgs.lib.toInt (builtins.head (pkgs.lib.throwIf (bootAbiMatch == null)
        "flake.nix: could not parse ENGINE_ABI from runtime/abi.js" bootAbiMatch));

      # ---- assembled guest system closure (boot layout) ---------------------
      # Defined after wasmInitramfs below (Nix `let` is recursive) so G6 can
      # embed the bootable kernel+initramfs into the system closure.
      wasmToplevel = import ./userspace/toplevel.nix {
        pkgs = cross;
        busybox = wasmBusybox;
        etc = wasmSystem.config.system.build.etc;
        systemPath = wasmSystem.config.system.path;
        passwd = wasmPasswd.passwd;
        group = wasmPasswd.group;
        inittab = wasmInittabNommu;
        activate = wasmActivate;
        # G6: kernel + initramfs must be in the system closure so installed
        # boots can export them without the ISO (yore-bootloader / G5).
        kernel = kernel;
        initramfs = wasmInitramfs;
        kernelAbi = bootKernelAbi;
        yoreBootloader = wasmYoreBootloader;
      };

      # ---- thin initramfs /init (generated) + the initramfs cpio ------------
      wasmBootstrap = import ./userspace/bootstrap.nix {
        pkgs = cross;
        nixpkgsChannel = wasmNixpkgsChannel;
      };
      # #131 prove-then-flip: the same bootstrap in real-fork mode (skips the
      # NOMMU forkshell-ash promotion) for the software-MMU full-stack boot smoke.
      wasmBootstrapFork = import ./userspace/bootstrap.nix {
        pkgs = cross;
        nixpkgsChannel = wasmNixpkgsChannel;
        forkMode = true;
      };
      initramfsExtraBins = [ wasmWlTest wasmWlHandshake wlEyes wlAnim westonFlowers wlInputProbe libffiSelftest wlText glibSelftest pangoText gtkHello cross.galculator pthreadExitTest sigalrmTest killWakeTest pingPaceTest pingPaceProbe yorectlAgent ninepdDaemon seedCacheRelease fpcastVtableTest widgetFactory gtkDemo wlServerFfi sommelier wlPoolChurn wasmDltest alsaTone execRejectTest spawnCanaryTest ];
      # Issue #145: alsa-lib's runtime config tree for the busybox-only boot
      # (the snd smoke points ALSA_CONFIG_DIR/ALSA_CONFIG_PATH at it; a
      # nix:true boot resolves the compiled-in /nix/store datadir instead).
      initramfsExtraShare = [ { name = "alsa"; path = "${cross.alsa-lib}/share/alsa"; } ];
      wasmInitramfs = import ./userspace/initramfs.nix {
        inherit pkgs; busybox = wasmBusybox; init = wasmBootstrap;
        extraBins = initramfsExtraBins ++ [ sqliteRollbackTest ];
        extraShare = initramfsExtraShare;
      };
      # #131 prove-then-flip: the same initramfs with the REAL-FORK busybox +
      # bootstrap, for booting the FULL nix system on .#kernel-mmu-a2 (the
      # prerequisite gate before any accommodation can be deleted). The graphics
      # extraBins/extraShare are unchanged — the engine software-MMU-instruments
      # each binary at load.
      wasmInitramfsFork = import ./userspace/initramfs.nix {
        inherit pkgs; busybox = wasmBusyboxFork; init = wasmBootstrapFork;
        extraBins = initramfsExtraBins ++ [ sqliteWalTest ];
        extraShare = initramfsExtraShare;
      };

      # ---- the on-demand compiler-toolchain packages -----------------------
      # One source of truth for the four packages the guest installs on demand;
      # the .#wasm-binary-cache catalogs (pkgs.nix + paths.nix) derive from it.
      wasmDevPaths = [ guestClang guestCc guestCxx makeWasm ];

      # ---- the base-system store closure as a single squashfs image (#43) ---
      wasmBaseSquashfs = import ./userspace/base-squashfs.nix {
        inherit pkgs; toplevel = wasmToplevel;
        channel = wasmNixpkgsChannel;
      };

      # ---- Nix 2.34.7 itself, cross-compiled to wasm ------------------------
      nixSrc = pkgs.fetchFromGitHub {
        owner = "NixOS";
        repo = "nix";
        rev = "2.34.7";
        hash = "sha256-uj5KNW8Vdm60FCUxD2KsrCVH/WwoemvczWmmrb3Gvlo=";
      };
      nixWasm = import ./nix-wasm.nix {
        inherit pkgs cross sysroot kernelHeaders libcxx compilerRt nixSrc muslFork;
      };

      # nix.wasm is statically linked, but the wasm binary embeds dead build-time
      # store-path strings (openssl-static/boost-static-dev/nlohmann_json), which
      # Nix scans as references — transitively dragging native glibc + its
      # thousands of locale files into the wasm-system closure (it bloated the
      # served /nix closure to ~258MB). The guest never touches those host paths,
      # so strip them (the standard removeReferencesTo technique) via a cheap
      # post-process — no nix rebuild. Result: nix-wasm's closure is just its own binary.
      nixWasmClean = pkgs.runCommand "nix-wasm-2.34.7"
        {
          nativeBuildInputs = [ pkgs.nukeReferences ];
          # config/nix.nix reads `nix.package.version` (for nix.conf generation).
          version = nixWasm.version;
        }
        ''
          mkdir -p $out/bin
          cp -a ${nixWasm}/bin/. $out/bin/
          chmod -R u+w $out/bin
          nuke-refs $out/bin/nix
        '';

      # ---- fork variant: real-fork nix.wasm + squashfs for the software-MMU boot
      # (#175). nix's own startProcess CLONE_VM|CLONE_VFORK spawn SIGSEGVs under the
      # software MMU — the CLONE_VM child gets a PRIVATE page table, so the parent-
      # mmap'd child stack (a nix `startProcess` allocates the child stack in the
      # parent's mm) is unmapped in the child and the child's first stack write
      # faults with no VMA. The fork variant compiles nix.wasm with -DWASM_REAL_FORK
      # (upstream's `else pid = fork();` path) linked against muslFork's asyncify
      # _Fork seam + a whole-module wasm-opt --asyncify, and bakes it into a PARALLEL
      # squashfs (real-fork busybox + the fork bootstrap, matching .#wasm-initramfs-
      # fork). Phase 3 promotes this build to the shipped default; the old
      # clone-vfork build remains under the explicit supported `-nommu` attrs.
      nixWasmFork = import ./nix-wasm.nix {
        inherit pkgs cross sysroot kernelHeaders libcxx compilerRt nixSrc muslFork;
        realFork = true;
      };
      nixWasmForkClean = pkgs.runCommand "nix-wasm-fork-2.34.7"
        {
          nativeBuildInputs = [ pkgs.nukeReferences ];
          version = nixWasmFork.version;
        }
        ''
          mkdir -p $out/bin
          cp -a ${nixWasmFork}/bin/. $out/bin/
          chmod -R u+w $out/bin
          nuke-refs $out/bin/nix
        '';
      wasmSystemFork = import ./userspace/system.nix {
        inherit nixpkgs cross;
        busybox = wasmBusyboxFork;
        dbusPackage = guestDbus;
        # #131 slice-1 (MMU-profile isolation, 2026-08-13): wasmAsh
        # dropped from this profile's toolchain. The fork guest's /bin/sh is
        # busybox-fork's own stock hush applet (userspace/busybox-fork.nix) —
        # bootstrap.nix's forkshell-ash `/bin/sh` promotion is unconditionally
        # skipped in forkMode (`pkgs.lib.optionalString (!forkMode) ...`), and
        # nothing else in the fork boot path (initramfsExtraBins, the fork
        # bootstrap script) references `ash`/`wasmAsh` — it rode along in
        # environment.systemPackages purely as unused closure weight. The
        # NOMMU profile (wasmSystem above) is untouched: forkshell ash stays
        # its `/bin/sh`. See docs/superpowers/specs/2026-07-01-cleanup-131-
        # audit.md's slice-1 REVERT list.
        toolchain = [ nixWasmForkClean ];
        nixPackage = nixWasmForkClean;
        useSQLiteWAL = true;
        # Shared app/X11 package set (sharedAppPackages, defined above) — was
        # `[ wasmDltest ]` alone, the drift that caused the fork guest's
        # xwaylandLine `sommelier -X` respawn to assert-abort forever (see
        # sharedAppPackages' comment above for the full diagnosis). Fixed
        # 2026-08-13.
        extraSystemPackages = [ wasmYoreSystem x11TrayBridge x11AttentionFixture guestStatusNotifier guestDesktopFixture ] ++ sharedAppPackages;
      };
      wasmPasswdFork = import ./userspace/passwd.nix {
        lib = cross.lib;
        pkgs = cross;
        config = wasmSystemFork.config;
      };
      wasmToplevelFork = import ./userspace/toplevel.nix {
        pkgs = cross;
        busybox = wasmBusyboxFork;
        etc = wasmSystemFork.config.system.build.etc;
        systemPath = wasmSystemFork.config.system.path;
        passwd = wasmPasswdFork.passwd;
        group = wasmPasswdFork.group;
        inittab = wasmInittab;
        activate = wasmActivate;
        # G6: same bootloader artifacts as wasmToplevel. The MMU prove-then-flip
        # guest boots kernel-mmu-a2 + wasmInitramfsFork; embed those so activate
        # can export a coherent mirror (and toplevel.nix's required args are met).
        kernel = kernelMmuA2;
        initramfs = wasmInitramfsFork;
        kernelAbi = bootKernelAbi;
        yoreBootloader = wasmYoreBootloader;
      };
      wasmBaseSquashfsFork = import ./userspace/base-squashfs.nix {
        inherit pkgs;
        toplevel = wasmToplevelFork;
        channel = wasmNixpkgsChannel;
      };

      # ---- Wasm binary cache: the on-demand compiler toolchain (#43/#2/#1) -----
      # A standard file:// Nix binary cache (nix-cache-info + narinfo + nar/) for
      # the in-guest compiler tools. Served by runtime/nix-cache.js and substituted
      # in-guest via `nix-env -iA` (bootstrap copies /nix-cache/pkgs.nix to
      # ~/.nix-defexpr at boot). The tools are NOT in the base squashfs; they
      # arrive on demand through substitution.
      # ---- the in-guest `nixpkgs` channel (M1): the pinned nixpkgs evaluated
      # against the wasm crossSystem, so the guest can `nix-env -iA nixpkgs.<pkg>`
      # exactly like a real NixOS system, not just the 4-entry toolchain catalog.
      # The crossSystem set is PROVEN to evaluate in-guest to wasm .drvs (cross.file
      # / cross.hello) — docs/superpowers/notes/2026-06-28-nixpkgs-in-guest-eval.md.
      # localSystem is pinned to the build host so guest-evaluated .drv hashes match
      # the host's published outputs (substitution). The channel TREE is served at
      # /nix-cache/channel (9P); nixpkgs is published separately + reached via
      # <nixpkgs> so the toolchain `wasm-tools` channel never pulls nixpkgs.
      wasmNixpkgsChannel = import ./userspace/wasm-nixpkgs-channel.nix {
        inherit pkgs self;
        localSystem = system;
        nixpkgsRev = nixpkgs.rev;
        nixpkgsNarHash = nixpkgs.narHash;
      };

      # Curated set of nixpkgs packages PUBLISHED for `nix-env -iA nixpkgs.<pkg>`
      # (the channel can EVALUATE any package, but only published outputs can be
      # SUBSTITUTED — the rest fail to realise, exactly like an uncached package on
      # a real NixOS system). Validated in-guest: `nix-env -iA nixpkgs.file` →
      # substitutes + installs + `file --version` runs. ALL outputs of each package
      # are rooted (nix-env installs meta.outputsToInstall, e.g. [out man] for file;
      # publishing only `out` makes nix fall back to building the package's full
      # build closure from source). Grow this list as more packages are confirmed
      # to cross-build to wasm32-NOMMU.
      wasmPublishedPkgs = [ cross.file cross.hello cross.gcolor3 ];
      allOutputs = drv: map (o: drv.${o}) drv.outputs;
      # Cross-built bootstrap outputs are the only host-built executables the
      # native stdenv needs. Fixed-output sources are rooted separately below;
      # the guest channel instantiates native derivations itself, so their .drv
      # files and unrealised outputs must not enter the host-built cache.
      wasmNativeSeedDrvs = [
        wasmBusyboxFork
        wasmNativeSeedBash
        wasmNativeSeedMake
        wasmNativeCC
        libffiTrampolines
        cross.curlMinimal
        cross.cacert
      ] ++ builtins.attrValues wasmNativeSeedPackages;
      wasmNativeSeedPaths = builtins.concatMap allOutputs wasmNativeSeedDrvs;
      wasmBinaryCache = import ./userspace/binary-cache.nix {
        inherit pkgs;
        devPaths = wasmDevPaths;
        # Publish the pinned nixpkgs source so the channel's fixed-output
        # fetchTarball can substitute the identical content-addressed store path
        # when a nixpkgs attribute is evaluated, plus the curated outputs above.
        # (The channel TREE is baked into the squashfs instead — it needs directory
        # traversal, which the flat binary-cache 9P export does not provide.)
        extraRootPaths =
          [ nixpkgs.outPath ]
          ++ builtins.concatMap allOutputs wasmPublishedPkgs
          ++ wasmNativeSeedPaths
          ++ [ wasmNativeHelloSource wasmNativeWgetSource ];
      };

      # ---- the versioned `linux` boot bundles (pc#315 / dual-mode channel) ---
      # Each process model gets a coherent vmlinux + initramfs + squashfs +
      # manifest(minEngine) iso9660 image. The publisher exposes both in one
      # backward-compatible channel pointer: MMU remains the default/top-level
      # image, while yore-pc can explicitly select NOMMU. nix-cache stays a
      # separate lazy R2 cache shared by both modes.
      linuxImage = import ./userspace/linux-image.nix {
        inherit pkgs nixpkgs;
        kernel = kernelMmuA2;
        initramfs = wasmInitramfsFork;
        squashfs = wasmBaseSquashfsFork;
      };
      linuxImageNommu = import ./userspace/linux-image.nix {
        inherit pkgs nixpkgs;
        kernel = kernel;
        initramfs = wasmInitramfs;
        squashfs = wasmBaseSquashfs;
      };

      # Browser-ready installed-system baselines. Unlike the legacy installer
      # images above, these carry a preformatted ext2 filesystem as a compressed
      # sparse CBHD baseline. pc mounts it immediately and persists only later
      # writes; legacy channel variants remain published for older clients.
      wasmStateBaseline = import ./userspace/state-baseline.nix {
        inherit pkgs;
        toplevel = wasmToplevelFork;
        channel = wasmNixpkgsChannel;
        mode = "mmu";
      };
      wasmStateBaselineNommu = import ./userspace/state-baseline.nix {
        inherit pkgs;
        toplevel = wasmToplevel;
        channel = wasmNixpkgsChannel;
        mode = "nommu";
      };
      linuxInstalledImage = import ./userspace/linux-image.nix {
        inherit pkgs nixpkgs;
        kernel = kernelMmuA2;
        initramfs = wasmInitramfsFork;
        stateBaseline = wasmStateBaseline;
        mode = "mmu";
      };
      linuxInstalledImageNommu = import ./userspace/linux-image.nix {
        inherit pkgs nixpkgs;
        kernel = kernel;
        initramfs = wasmInitramfs;
        stateBaseline = wasmStateBaselineNommu;
        mode = "nommu";
      };

      # ---- nix-wasm#202 PR-1: the spawn-contract gate (see spikes/
      # spawn-contract/check.nix + userspace/spawn-contract-sweep.nix for the
      # full rationale). Named with a hyphen (matching every other guest attr
      # in this flake), so bound here rather than as a bare identifier inside
      # the non-`rec` `packages` attrset below (`spawn-linkcheck` there would
      # parse as the subtraction `spawn - linkcheck`).
      spawnLinkcheck = import ./spikes/spawn-contract/check.nix { inherit cross; profile = "nommu-spawn"; };
      spawnLinkcheckFork = import ./spikes/spawn-contract/check.nix { inherit cross muslFork; profile = "mmu-fork"; };
      # Roots common to both profiles' sweeps: everything a guest of that
      # profile can end up running, not just its boot-time initramfs/toplevel
      # closure — the on-demand compiler toolchain (`wasmDevPaths`: guest-clang
      # + guest-cc/cxx + make-wasm, substituted via `nix-env -iA wasm-tools.*`)
      # and the curated nixpkgs catalog (`wasmPublishedPkgs`, `nix-env -iA
      # nixpkgs.*`) are NOT in either profile's initramfs/toplevel closure
      # (userspace/binary-cache.nix serves them lazily, on demand) but ARE
      # real wasm modules the guest substitutes and runs — most pointedly
      # `guestClang` itself (~57MB, NOT asyncified either way), which is
      # exactly as exposed to the #202 finding post-flip as anything else.
      # Found missing here by review (nix-wasm#202); added rather than
      # narrowing the "every real wasm module" claim, since neither toolchain
      # nor nixpkgs catalog is profile-specific (one `cross` package set
      # backs both), so sweeping them costs nothing extra per profile beyond
      # what CI already builds+caches in the `toolchain`/`artifacts` jobs.
      guestSweepCommonRoots = wasmDevPaths ++ wasmPublishedPkgs;
      guestSpawnContractNommu = import ./userspace/spawn-contract-sweep.nix {
        inherit pkgs;
        name = "guest-spawn-contract-nommu";
        profile = "nommu-spawn";
        roots = [ wasmBusybox wasmToplevel wasmBootstrap sqliteRollbackTest ] ++ initramfsExtraBins ++ guestSweepCommonRoots;
        # MEASURED (2026-08-13, against real already-built store paths
        # covering the busybox/toplevel/initramfs-extraBins portion of this
        # root set — busybox-wasm32-nommu, nix-wasm, ash, and every
        # environment.systemPackages app): zero modules import capture_stack,
        # as the nommu-spawn profile requires. The promoted default libc now
        # contains the fork seam, but no ordinary NOMMU closure module calls
        # fork(), and capture_stack remains outside the shared allow-list. The
        # toolchain/nixpkgs-catalog roots added by review were NOT separately
        # re-measured against a from-scratch nommu build (guest-clang etc.
        # don't call fork() and were already confirmed capture_stack-free in
        # the mmu-fork sweep below, which is the harder case — see that
        # sweep's own comment) — CI's own build is what closes this.
        expectCaptureStackCount = 0;
        # Identity, not just count (review finding, nix-wasm#202): a bare
        # count of 0 already implies an empty importer set, but pinning the
        # (empty) name list too keeps this profile's assertion shape
        # consistent with the fork profile's below, and costs nothing.
        expectCaptureStackNames = [ ];
        # MEASURED (2026-08-14, a real `nix build .#guest-spawn-contract-nommu`
        # in this session, --option build-dir /dev/shm to work around this
        # host's near-full root disk — nix-wasm#202, found by review): 195
        # distinct wasm modules swept. Pinned as a FLOOR (5 below the measured
        # value, not the exact count) rather than an exact count like the
        # capture_stack count above — this total legitimately grows as new
        # packages/roots are added (unlike the capture_stack set, which is
        # semantically supposed to stay exactly {}), so a floor catches a real
        # collapse (a root path typo, a build that stopped producing dylink
        # sections) without going red on every ordinary addition.
        expectMinModules = 190;
      };
      guestSpawnContractFork = import ./userspace/spawn-contract-sweep.nix {
        inherit pkgs;
        name = "guest-spawn-contract-fork";
        profile = "mmu-fork";
        roots = [ wasmBusyboxFork wasmToplevelFork wasmBootstrapFork sqliteWalTest ] ++ initramfsExtraBins ++ guestSweepCommonRoots;
        # MEASURED (2026-08-13, against real already-built store paths, via
        # two independent methods — a direct store-path sweep of the fork
        # toplevel's system-path + initramfs extraBins, and a from-scratch
        # streaming extraction of a built .#wasm-initramfs-fork's
        # initramfs.cpio.gz): EXACTLY 2 modules import capture_stack —
        # busybox-wasm32-fork and nix-wasm-fork. Every other module checked
        # (25 of the 29 initramfs extraBins, the full games/apps set
        # installed via environment.systemPackages, dltest's dl-loader
        # probes) shows none. gtk3-demo / gtk3-widget-factory (the two
        # largest initramfs binaries, ~37MB each, not in my own original
        # measurement pass) were independently built and swept by adversarial
        # review and confirmed clean too. The toolchain/nixpkgs-catalog roots
        # added by that same review (guestClang et al., ~57MB, NOT
        # asyncified) were not themselves re-measured against a real build —
        # they don't call fork() so "clean" is the expected/required result,
        # but CI's own from-scratch sweep is what actually confirms it; this
        # pinned count is the regression guard from here forward (if CI's
        # complete sweep ever disagrees, THIS assertion is what turns the job
        # red rather than the drift going unnoticed).
        # Updated for PR #250's guestDbus (`forkStdenv.enableForkFor cross.dbus`,
        # MMU/fork only): libdbus-1 references fork() so 9 of the 10 dbus
        # binaries import capture_stack (dbus-cleanup-sockets does not).
        # toolchain/wasm-fork-stdenv.nix walks all outputs and bin/sbin/libexec
        # so every one of them — including $out/libexec/dbus-daemon-launch-helper
        # and $lib/bin/dbus-launch — is asyncified and exports the full Binaryen
        # asyncify ABI alongside busybox and nix.
        expectCaptureStackCount = 11;
        # Identity, not just count (review finding, nix-wasm#202): a count
        # match alone cannot tell "the right modules use fork" from "some OTHER
        # module gained a fork path while one of the real ones lost it" — e.g.
        # after the musl TU split (spikes/spawn-contract/check.nix's AXIS-1
        # note), busybox-fork could stop pulling _Fork.c (fork silently gone
        # from the guest's actual /bin/sh) while some unrelated binary picks up
        # capture_stack some other way; the COUNT alone would stay unchanged
        # and this gate would stay green through a real regression. Basenames
        # (not full store paths) — `$out/bin/busybox` and `$out/bin/nix` are
        # each realpath-deduped from a symlink farm, so the on-disk FILE name is
        # what a sweep observes, not either package's derivation/attr name.
        expectCaptureStackNames = [
          "busybox"
          "dbus-daemon"
          "dbus-daemon-launch-helper"
          "dbus-launch"
          "dbus-monitor"
          "dbus-run-session"
          "dbus-send"
          "dbus-test-tool"
          "dbus-update-activation-environment"
          "dbus-uuidgen"
          "nix"
        ];
        # The same conservative floor as the NOMMU sweep. The two profiles
        # traverse the same catalog/toolchain roots and parallel image roots;
        # the exact totals may differ, but either falling below 190 means the
        # sweep stopped seeing a material part of the guest world. #209's
        # shared wasm-ld filter fix removes the --start-group/--end-group
        # build break that previously prevented this guard from running from
        # scratch; CI now proves both the link fix and this closure floor.
        expectMinModules = 190;
      };
        in
        {
          # The FULL wasm32 cross package set — exposing it as legacyPackages lets
          # `nix build .#<anypkg>` work ad hoc (e.g. `.#wayland`, `.#pixman`) without
          # enumerating it in `packages` below.
          legacyPackages = cross;

          checks = {
            wasm-native-eval = wasmNativeEvalCheck;
          };

          packages = {
        # Sanity anchor: the stock-LLVM-21 pin the whole plan rests on.
        llvmCheck = pkgs.writeText "llvm-version" pkgs.llvmPackages_21.clang.version;

        inherit compilerRt musl kernelHeaders libcxx sysroot;

        # #129 Track B: the fork variant of musl (fork() over the asyncify seam).
        # Build-verifies the userspace half of real fork() compiles.
        musl-fork = muslFork;
        # #129: the real-fork PID-1 for the MMU fork smoke → $out/bin/fork-init.
        fork-init = forkInit;
        # #131/#129: fork+exec+wait capstone → $out/bin/fork-exec-init + exec target.
        fork-exec-init = forkExecInit;
        exec-child = execChild;
        # #131 diagnosis: exec'd-task-forks isolation test.
        grandfork-init = grandforkInit;
        grandfork-child = grandforkChild;
        deepfork-init = deepforkInit;
        deepfork-child = deepforkChild;
        deepfork-exec-init = deepforkExecInit;
        deepfork-sig-child = deepforkSigChild;

        # Kernel-only patched lld with wasm-ld GNU linker-script support.
        patched-lld = patchedLld;

        # Kernel cc/ld wrapper toolchain (fake-llvm equivalent) for inspection.
        kernel-cc = kernelCC;

        # Phase 3: the checked software-MMU/fork guest is the public default.
        # Keep explicit supported attrs for yore-pc's selectable NOMMU mode and
        # the former MMU names so callers can migrate without ambiguity.
        kernel = kernelMmuA2;
        kernel-nommu = kernel;
        kernel-mmu = kernelMmu;
        kernel-mmu-a2 = kernelMmuA2;
        kernel-mmu-a2-dbg = kernelMmuA2Dbg;
        kernel-debug-nommu = kernelDebugNommu;

        # Smoke test for the cc-wrapper over the nix-built sysroot.
        crossZlib = cross.zlib;

        # The patched guest busybox (clone-spawn fix) + its musl-patched UAPI
        # headers — exposed for build/inspection before wiring into the system.
        # The in-guest compiler: $out/bin/{clang,wasm-ld} (+ lib/clang resource dir).
        guest-clang = guestClang;

        # #173 native-in-guest package set and its host-crossed bootstrap roots.
        # `wasm-native-hello`/`wget` are exposed for drv inspection only: their
        # system is wasm32-linux, so they must be realised by the booted guest.
        wasm-native-stdenv = wasmNative.stdenv;
        wasm-native-seed-bash = wasmNativeSeedBash;
        wasm-native-seed-make = wasmNativeSeedMake;
        wasm-native-bootstrap-cc = wasmNativeCC;
        wasm-native-hello = wasmNativeHello;
        wasm-native-wget = wasmNativeWget;

        # Opt-in ccache build variants of the two from-source LLVM derivations —
        # for the dev iteration loop only (need `extra-sandbox-paths`; CLAUDE.md
        # § ccache). Byte-identical outputs to guest-clang/kernel, built faster.
        guest-clang-ccache = guestClangCcache;
        kernel-ccache = kernelCcache;

        # The in-guest cc pipeline: $out/sys/{musl,clang} sysroot dir + $out/bin/cc.
        cc-sysroot = ccSysroot;
        guest-cc = guestCc;
        guest-cxx = guestCxx;
        guest-ash = wasmAsh;

        # In-guest make (pdpmake → $out/bin/make).
        make-wasm = makeWasm;

        userspace-busybox = wasmBusyboxFork;
        userspace-busybox-nommu = wasmBusybox;
        # Compatibility name for the now-default real-fork busybox.
        userspace-busybox-fork = wasmBusyboxFork;
        userspace-busybox-kernel-headers = wasmBusyboxKernelHeaders;

        # Wayland Phase 1 (1b M3): /dev/wl0 round-trip self-test guest binary.
        wltest = wasmWlTest;

        # #11 items 2/3: userspace test driving the virtio_wl wl_shm
        # NEW_ALLOC/SEND path for the MMU parity smoke (wl-shm-mmu-smoke.mjs).
        wl-shm-test = wasmWlShmTest;

        # Wayland Phase 1 (1d M2): the stock-libwayland registry-handshake client.
        wlhandshake = wasmWlHandshake;

        # Task 2 (Sommelier/virtwl de-risk B): libwayland-server wl_closure_invoke
        # → ffi_call proof. In-process socketpair, custom test_ffi protocol, asserts
        # server ping handler fires via SERVER-side ffi_call → $out/bin/wl-server-ffi.
        wl-server-ffi = wlServerFfi;

        # Wayland Phase 2 (2c): wl-eyes — the first end-user Wayland app
        # (wl_shm + xdg-shell + wl_pointer) cross-built to wasm → $out/bin/wl-eyes.
        wl-eyes = wlEyes;

        # Wayland Phase 2 (4b): weston-flowers — real upstream weston demo
        # (cairo toytoolkit) cross-built to wasm → $out/bin/weston-flowers.
        weston-flowers = westonFlowers;

        # Wayland Phase 4f: wl-anim — self-animating frame-callback client →
        # $out/bin/wl-anim. Proves the steady-state render loop self-sustains.
        wl-anim = wlAnim;

        # M0 (galculator): wl-input-probe — wl_seat/pointer/keyboard event logger →
        # $out/bin/wl-input-probe. Manual proof that browser input reaches the guest.
        wl-input-probe = wlInputProbe;

        # M1 (galculator): libffi-selftest — in-guest unit test for the raw wasm
        # FFI backend's f32/f64/i64 by-value argument support → $out/bin/libffi-selftest.
        libffi-selftest = libffiSelftest;

        # Regression test for detached-thread exit on wasm (patches/musl/0008) →
        # $out/bin/pthread-exit-test.
        pthread-exit-test = pthreadExitTest;

        # #131: mode-specific SQLite concurrency probes. MMU uses WAL; NOMMU
        # uses truncate journaling while keeping serialized threading enabled.
        sqlite-wal-test = sqliteWalTest;
        sqlite-rollback-test = sqliteRollbackTest;

        # Regression test for async SIGALRM / setitimer(ITIMER_REAL) delivery
        # on the wasm guest (#35) → $out/bin/sigalrm-test.
        sigalrm-test = sigalrmTest;
        # minimal PID-1 for the software-MMU smoke (#128) → $out/bin/mmu-init.
        mmu-init = mmuInit;
        # demand-paging PID-1 for the A2 smoke (#128) → $out/bin/mmu-init-a2.
        mmu-init-a2 = mmuInitA2;

        # Diagnostic reproducer for #35's `timeout 2 sleep 10` hang (cross-process
        # kill() async-signal wake) → $out/bin/kill-wake-test.
        kill-wake-test = killWakeTest;
        # Reduced reproducer for the posix_spawn() parent-static-memory
        # corruption found debugging Xvfb's xkbcomp spawn (worker #6) →
        # $out/bin/spawn-canary-test.
        spawn-canary-test = spawnCanaryTest;
        spawn-canary-test-diag-sleep = spawnCanaryTestDiagSleep;
        # #179: the host-rejected-image fixture + its conforming twin (see
        # userspace/exec-reject-test.nix) -> $out/bin/{exec-reject-test,exec-ok-test}.
        exec-reject-test = execRejectTest;

        # 2026-08-05 MMU ship-plan Phase-1 precondition (toolchain half): the
        # real-fork autotools acceptance fixture (see
        # userspace/autotools-fixture.nix) -> $out/{configure.ac,configure,
        # Makefile.in,prog.c}. Consumed by
        # runtime/demo/node/autotools-fork-smoke.mjs via AUTOTOOLS_FIXTURE.
        autotools-fixture = autotoolsFixture;
        # Hard-gated host-side proof that patches/busybox/0009+0010 make hush
        # run a real generated configure end to end — see
        # userspace/autotools-fixture-hush-check.nix; wired into nix-wasm.yml.
        autotools-fixture-hush-check = autotoolsFixtureHushCheck;

        # Faithful no-network reproducer for #75 (busybox `ping` one-packet-then-
        # hang): SA_RESTART one-shot handler re-armed in itself → $out/bin/ping-pace-test.
        ping-pace-test = pingPaceTest;

        # #75 localizer (control / restart / xcpu / repro / transparent) →
        # $out/bin/ping-pace-probe.
        ping-pace-probe = pingPaceProbe;

        # Guest /Ctl desktop-control agent over AF_VSOCK (issue #60 Phase 2) →
        # $out/bin/yorectl.
        yorectl = yorectlAgent;

        # Issue #145: the in-guest ALSA test tone for the virtio-snd sound card
        # → $out/bin/alsa-tone.
        alsa-tone = alsaTone;

        # Read-only 9P rootfs server for pc's /Linux mount (pc#472) →
        # $out/bin/ninepd.
        ninepd = ninepdDaemon;

        # First-boot installer cache bounding helper → $out/bin/seed-cache-release.
        seed-cache-release = seedCacheRelease;

        # Diagnostic: --fpcast-emu rodata-vtable dispatch test → $out/bin/fpcast-vtable-test.
        fpcast-vtable-test = fpcastVtableTest;

        # M2 (text stack): wl-text — fontconfig→freetype→harfbuzz→cairo-ft proof →
        # $out/bin/wl-text (--selftest is the headless CI gate).
        wl-text = wlText;

        # M3a (galculator): glib-selftest — gobject + the M1 libffi double-marshaller
        # proof → $out/bin/glib-selftest.
        glib-selftest = glibSelftest;

        # M3a (galculator): pango-text — pango-layout → cairo image surface render
        # proof (--selftest is the headless CI gate) → $out/bin/pango-text.
        pango-text = pangoText;

        # M3b (galculator): gtk-hello — the GTK3 hello-window proof. --selftest is the
        # headless CI gate (gtk_init + GtkWindow + GtkLabel widget tree) → $out/bin/gtk-hello.
        gtk-hello = gtkHello;

        # M-X4 (XChat/X11 epic): the cross-built GTK2 library itself, exposed
        # standalone so `nix build .#gtk2` isolates a GTK2 cross-build failure
        # from gtk2-hello's own build (same posture as `dep-*` for the M-X0
        # X11 client libs). See deps-overlay.nix's "GTK2 cross-build" section.
        gtk2 = cross.gtk2;

        # M-X4: gtk2-hello — the GTK2 hello-window proof, over GTK2's X11
        # backend. --selftest is the headless CI gate (display-free, gtk_init
        # + GtkWindow + GtkLabel class registration) → $out/bin/gtk2-hello;
        # the live-window proof is runtime/demo/node/gtk2-x11-smoke.mjs
        # (Xvfb + xwd — headless-screenshottable, unlike gtk-hello's wayland
        # backend which needs a real compositor the node harness lacks).
        gtk2-hello = gtk2Hello;

        # M4: galculator — the headline GTK3 calculator. fpcast-emu post-link seam
        # applied (same gobject indirect-call fix as gtkHello/pangoText). Baked into
        # the initramfs as /bin/galculator; its $out/share/galculator/ui/*.ui ride the
        # served /nix closure.
        galculator = cross.galculator;

        # The parameterized link contract (nix-wasm#202): the promoted default
        # libc contains the fork seam, but a plain non-asyncified fork caller
        # must fail specifically on capture_stack while posix_spawn links. The
        # same pair is pinned for the MMU fork profile; only its explicitly
        # asyncified program links extend the import contract. Always builds
        # (link results written to $out/result).
        spawn-linkcheck = spawnLinkcheck;
        spawn-linkcheck-fork = spawnLinkcheckFork;

        # nix-wasm#202: the closure-wide sweep that guards the promoted
        # fork-capable libc default — see
        # userspace/spawn-contract-sweep.nix's header for why this is a
        # SEPARATE check derivation (not wired into the image builds
        # themselves) and scripts/wasm-check-imports.py's module docstring for
        # the capture_stack/asyncify-ABI mechanism it guards against. Sweeps
        # the SAME roots the real images are built from (busybox + every
        # initramfs extraBin + the toplevel system closure), not the packaged
        # (compressed) initramfs/squashfs artifacts. Bound above (with the
        # measurement record) alongside spawnLinkcheck/spawnLinkcheckFork, for
        # the same non-`rec`-attrset reason.
        guest-spawn-contract-nommu = guestSpawnContractNommu;
        guest-spawn-contract-fork = guestSpawnContractFork;

        # P2-2 (review of commit 99e7a73's __post_Fork TU split): the focused
        # muslFork link check. Asserts the asymmetry the split exists to
        # preserve — against the FORK-CAPABLE libc: posix_spawn() still LINKS (the
        # split keeps clone.o's __post_Fork references from dragging in _Fork.lo), and
        # a non-asyncified fork() FAILS to link specifically on `capture_stack` (not
        # merely "some error") — see spikes/spawn-contract/check-fork.nix's header for the
        # full rationale.
        musl-fork-linkcheck = import ./spikes/spawn-contract/check-fork.nix { inherit cross muslFork; };

        # #33: gtk3-widget-factory — the headline GTK3 app. GtkBuilder autoconnect
        # via add_callback_symbol (no GModule on the static guest). --selftest is the
        # headless gate (display-free GtkBuilder signal round-trip); the full window
        # renders in the browser (needs the musl/RAM/dev-shm fixes). → $out/bin/gtk3-widget-factory.
        widget-factory = widgetFactory;

        # gtk3-demo — GTK's demo browser; the first real GTK3 app with no GModule
        # signal autoconnect (C g_signal_connect). --selftest is the headless gate;
        # the full browser window renders in the browser. → $out/bin/gtk3-demo.
        gtk-demo = gtkDemo;

        # gcalctool — the classic GNOME calculator (6.6.2, pure C + GTK3), the
        # first app USING the Track C GModule/dlopen autoconnect (#130). Also
        # installs /bin/gcalccmd, the console engine front-end that the headless
        # gate computes 7*6=42 with (runtime/demo/node/gcalctool-smoke.mjs).
        gcalctool = cross.gcalctool;

        # l3afpad — GTK3 leafpad fork (#122): the first real GTK3 productivity
        # app (open/edit/save text, incl. /mnt/yore). Signals wired in C — no
        # GModule, the gtk3-demo posture. --selftest is the headless gate
        # (runtime/demo/node/l3afpad-smoke.mjs); the editor window + a /mnt/yore
        # save round-trip are the MANUAL browser check.
        l3afpad = cross.l3afpad;

        # xchat — M-X5 of the XChat/X11 epic, the headline app: XChat 2.8.8
        # over GTK2/X11 (userspace/xchat.nix). --selftest is the display-free
        # gate (servlist_init()'s built-in defaults + GTK2 widget class_init
        # through fpcast, runtime/demo/node/xchat-smoke.mjs); the same smoke
        # also drives a live Xvfb + xwd pixel proof of the real main window.
        xchat = cross.xchat;
        # `file(1)` + libmagic: identify a file's type. In the guest's
        # systemPackages (userspace/system.nix); exposed for building alone.
        file = cross.file;

        # gcolor3 — stock nixpkgs GTK3 color chooser; no per-app override needed
        # (shared cross fixes for libportal + wrapGAppsNoGuiHook + auto-fpcast
        # via gtk3). Published in wasmPublishedPkgs (#158).
        gcolor3 = cross.gcolor3;

        # GNOME games tier: librsvg 2.40 (last C release) + libcroco pins are
        # the shared SVG enabler; mahjongg (Vala-era autotools, shipped C) and
        # five-or-more (pure C, GtkBuilder/GModule autoconnect) are the first
        # two games. rsvg-convert is the tier's headless gate
        # (runtime/demo/node/rsvg-smoke.mjs); the game windows are browser
        # checks on the rig.
        librsvg = cross.librsvg;
        gnome-mahjongg = cross.gnome-mahjongg;
        five-or-more = cross.five-or-more;
        iagno = cross.iagno;
        gnome-mines = cross.gnome-mines;
        four-in-a-row = cross.four-in-a-row;
        tali = cross.tali;

        # Task 8: Sommelier — the guest Wayland compositor shim (virtwl/wl_shm path)
        # → $out/bin/sommelier.
        inherit sommelier;

        # Task 10 (leak regression, issue #7): wl-pool-churn — creates N wl_shm_pools
        # through Sommelier/virtwl and destroys them, asserting no kernel-side leak.
        # Gate: runtime/demo/node/sommelier-leak-smoke.mjs.
        wasm-pool-churn = wlPoolChurn;

        # Nix itself, cross-compiled → $out/bin/nix (the wasm binary). The
        # real-fork build is the default; retain the clone-vfork build explicitly
        # for the supported NOMMU mode and its dedicated CI job.
        nix-wasm = nixWasmFork;
        nix-wasm-nommu = nixWasm;

        # #175: the real-fork nix.wasm (upstream startProcess fork() + muslFork
        # asyncify seam) for the software-MMU guest — the clone-vfork spawn above
        # SIGSEGVs under the MMU. Baked into .#wasm-base-squashfs-fork.
        nix-wasm-fork = nixWasmFork;

        # Curated NixOS-module eval -> guest /etc.
        userspace-etc = wasmSystemFork.config.system.build.etc;
        userspace-etc-nommu = wasmSystem.config.system.build.etc;

        # Guest system profile (/run/current-system/sw): busybox + ncurses/terminfo.
        userspace-path = wasmSystemFork.config.system.path;
        userspace-path-nommu = wasmSystem.config.system.path;

        # Generated guest inittab (profile-absolute paths) — debug/inspection.
        wasm-inittab = wasmInittab;

        # Assembled guest system closure: $out/{etc,sw,init,activate} in boot layout.
        # wasmToplevelFork embeds the same kernelMmuA2 + wasmInitramfsFork pair
        # as linuxImage, so an installed generation cannot fall back to NOMMU.
        wasm-system = wasmToplevelFork;
        wasm-system-nommu = wasmToplevel;

        # The guest initramfs.cpio.gz (cross busybox + the generated thin /init).
        wasm-initramfs = wasmInitramfsFork;
        wasm-initramfs-nommu = wasmInitramfs;

        # Compatibility name for the now-default real-fork initramfs.
        wasm-initramfs-fork = wasmInitramfsFork;

        # The base-system store closure as a single squashfs image for virtio-blk.
        wasm-base-squashfs = wasmBaseSquashfsFork;
        wasm-base-squashfs-nommu = wasmBaseSquashfs;

        # Compatibility name for the now-default real-fork base squashfs.
        wasm-base-squashfs-fork = wasmBaseSquashfsFork;

        # Preformatted ext2 baselines and their channel images. New pc clients
        # prefer these; legacy squashfs images remain available in parallel.
        wasm-state-baseline = wasmStateBaseline;
        wasm-state-baseline-nommu = wasmStateBaselineNommu;
        linux-installed-image = linuxInstalledImage;
        linux-installed-image-nommu = linuxInstalledImageNommu;

        # Build the desktop bridge programs on their own in CI. A guest image
        # build also includes them, but exposing these derivations catches a
        # cross-compile failure before the much larger image is available.
        x11-tray-bridge = x11TrayBridge;
        x11-attention-fixture = x11AttentionFixture;
        guest-status-notifier = guestStatusNotifier;
        guest-desktop-fixture = guestDesktopFixture;

        # On-demand compiler toolchain as a Nix binary cache (#43/#2/#1):
        # nix-cache-info + narinfo + nar/ + pkgs.nix (the defexpr index).
        # Served by runtime/nix-cache.js; in-guest: `nix-env -iA guest-cc`.
        wasm-binary-cache = wasmBinaryCache;

        # The toolchain .drv closures the wasm-tools catalog (pkgs.nix) is
        # realised from — one .drv store path per line. `nix-env -iA
        # wasm-tools.<tool>` on a build-incapable guest SUBSTITUTES the .drv (then
        # the output), so once the guest substitutes from nix-wasm.cachix.org over
        # the wan0 Wisp uplink (exactly like real NixOS) the .drvs must be ON
        # Cachix. cachix-action's post-build-hook pushes only built OUTPUTS, so CI
        # reads this file and `cachix push`es each .drv closure explicitly (see
        # .github/workflows/nix-wasm.yml). Real NixOS never needs this: it
        # instantiates .drvs locally from nixpkgs — the static wasm-tools catalog
        # is the nix-wasm-specific bit that substitutes them. (The
        # `nix-env -iA nixpkgs.<pkg>` path instantiates locally too, needing only
        # the output, which is already on Cachix.)
        wasm-cache-drv-roots = pkgs.writeText "wasm-cache-drv-roots"
          (builtins.concatStringsSep "\n" (map (d: d.drvPath) wasmDevPaths));

        # The in-guest nixpkgs channel (M1): pinned nixpkgs + wasm cross config +
        # default.nix, so the guest can `nix-env -iA <any nixpkgs attr>` against the
        # wasm crossSystem. Build with `nix build .#wasm-nixpkgs-channel`; verify it
        # evaluates with e.g. `nix eval --raw -f <out>/default.nix file.drvPath`.
        wasm-nixpkgs-channel = wasmNixpkgsChannel;

        # In-guest dlopen/dlsym acceptance (#130): $out/bin/{dltest,dltest-fpcast}
        # + $out/share/dltest/*.so. Gate: runtime demo/node/dlopen-smoke.mjs.
        dltest = wasmDltest;

        # Production channel boot bundles: MMU is the default; NOMMU is an
        # equally supported selectable mode in yore-pc. Each evaluates the
        # process-model coherence assertion in userspace/linux-image.nix.
        linux-image = linuxImage;
        linux-image-nommu = linuxImageNommu;

        # Static passwd/group files for the wasm guest.
        userspace-passwd = pkgs.runCommand "userspace-passwd" { } ''
          mkdir -p $out
          cp ${wasmPasswd.passwd} $out/passwd
          cp ${wasmPasswd.group} $out/group
        '';
      }
      # Nix's C dependency closure, each cross-built to wasm. Exposed as
      # `dep-<name>` so `nix build -k .#dep-…` surfaces every failure at once.
      // builtins.listToAttrs (map (n: { name = "dep-${n}"; value = cross.${n}; }) [
        "bzip2"
        "xz"
        "sqlite"
        "openssl"
        "curl"
        "libgit2"
        "brotli"
        "libarchive"
        "editline"
        "libsodium"
        "boost"
        "nlohmann_json"
        "libblake3"
        "busybox"
        "ncurses" # userspace targets (Nix-built guest), exposed for build/testing
        "alsa-lib" # guest ALSA userspace (issue #145 — virtio-snd sound card)
        "libcanberra" # XDG event sounds over the ALSA backend (issue #145)
      ])
      # The Wayland stack (client + server libs), each cross-built to wasm.
      # Exposed as `wl-<name>` so `nix build -k .#wl-…` surfaces every cross
      # failure at once. wayland-scanner builds for the BUILD host (buildPackages
      # native/target split, same as wl-eyes); the libwayland-* libraries cross-
      # compile. These deps are what Sommelier + the stock-libwayland client test
      # (1d) link against. Only libffi needed an overlay fix (the raw backend, see
      # deps-overlay.nix); wayland/pixman/expat cross-build unmodified.
      // builtins.listToAttrs (map (n: { name = "wl-${n}"; value = cross.${n}; }) [
        "libffi"
        "expat"
        "wayland"
        "wayland-protocols"
        "pixman"
        # cairo: image-surface-only build (pixman+zlib) for the toolkit path —
        # backs stock cairo+wl_shm clients like weston-flowers. See deps-overlay.nix.
        "cairo"
      ])
      # M-X0 (XChat/X11 epic): the X11 client runtime closure, each cross-built to
      # wasm as a REAL runtime lib (not link-only) — see deps-overlay.nix's "X11
      # client runtime closure" section. Exposed as `dep-<name>` (same convention
      # as Nix's C dep closure above) so `nix build -k .#dep-libx11 …` surfaces
      # every cross failure at once. libxcb/libxau/libxdmcp already cross today
      # (the pre-existing libxcb closure, above); xtrans/xorgproto are header-only
      # and need no override.
      // builtins.listToAttrs (map (n: { name = "dep-${n}"; value = cross.${n}; }) [
        "libx11"
        "libxext"
        "libxrender"
        "libxrandr"
        "libxcursor"
        "libxfixes"
        "libxdamage"
        "libxcomposite"
        "libxi"
        "libxft"
      ])
      # M-X2 (XChat/X11 epic): the new runtime libs xeyes/xdpyinfo pull in
      # beyond M-X0's ten — see deps-overlay.nix's "xeyes / xwd / xdpyinfo"
      # section for why each is needed (libice/libsm/libxt/libxmu for xeyes'
      # Xt/Xmu toolkit chain, libxtst for xdpyinfo's one required extra dep).
      // builtins.listToAttrs (map (n: { name = "dep-${n}"; value = cross.${n}; }) [
        "libice"
        "libsm"
        "libxt"
        "libxmu"
        "libxtst"
      ])
      // {
        # M-X0 gate: symlinkJoin of the ten X11 client libs above (+ libxcb,
        # already cross-built) into one derivation. `nix build .#x11-libs` is the
        # milestone's single pass/fail signal — no boot needed yet (M-X1 is the
        # first one that runs anything against a real X server).
        x11-libs = pkgs.symlinkJoin {
          name = "wasm-x11-libs";
          paths = [
            cross.libxcb
            cross.libx11
            cross.libxext
            cross.libxrender
            cross.libxrandr
            cross.libxcursor
            cross.libxfixes
            cross.libxdamage
            cross.libxcomposite
            cross.libxi
            cross.libxft
          ];
        };

        # M-X1: cross-built Xvfb. See deps-overlay.nix's "xorg-server (Xvfb)".
        inherit xserver;

        # M-X1's probe: the libxcb client proof against it.
        x11-probe = x11Probe;

        # M-X2: the first real X clients — see deps-overlay.nix's
        # "xeyes / xwd / xdpyinfo" section. `nix build .#x11-apps` is the
        # milestone's single pass/fail signal for all three at once.
        xeyes = xeyesApp;
        xwd = xwdApp;
        xdpyinfo = xdpyinfoApp;
        x11-apps = pkgs.symlinkJoin {
          name = "wasm-x11-apps";
          paths = [ xeyesApp xwdApp xdpyinfoApp ];
        };

        # M-X3: cross-built Xwayland. See deps-overlay.nix's "Xwayland"
        # section. `nix build .#xwayland` → $out/bin/Xwayland.
        xwayland = xwaylandApp;
      };
        };
      # Phase 5 (#2): expose the package set for every supported build host.
      # x86_64-linux is the CI/cache host (fully-cached nixpkgs + Cachix);
      # aarch64-linux is local dev. `nix build .#<pkg>` selects the runner's
      # system automatically.
      perSystem = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] packagesFor;
    in
    {
      packages = builtins.mapAttrs (_: v: v.packages) perSystem;
      legacyPackages = builtins.mapAttrs (_: v: v.legacyPackages) perSystem;
      checks = builtins.mapAttrs (_: v: v.checks) perSystem;
    };
}
