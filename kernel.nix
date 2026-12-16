# The wasm guest kernel: vmlinux.wasm, built reproducibly from the pinned
# joelseverin/linux source (the out-of-tree wasm Linux arch port) with stock
# clang-21 + the kernel-only patched wasm-ld (GNU linker-script support), via
# the fake-llvm-equivalent wrappers in kernelCC.
#
# This is the Nix port of pc's build.sh `build_kernel`: configure
# (wasm32_nommu_defconfig + the host-integration toggles), `make … vmlinux`,
# then `cp build/vmlinux $out/vmlinux.wasm` (wasm-ld emits the .wasm directly —
# no ELF->wasm step). The base kernel patches include the remaining wasm host
# integration and memory-model fixes (single-CPU pin, 16K kernel stack, 4 MiB
# user stack, and the force-max-order Kconfig knob). The config toggle list
# mirrors build.sh `configure_kernel()`: NET + 9P
# + the host-callback transport, devtmpfs (for /dev/hvcN), POSIX file locking,
# the stack-end canary (#118), a 256 MiB buddy max order (#139 — both profiles
# retain kernel-side contiguous allocations), PLUS CONFIG_OVERLAY_FS (Plan 2:
# read-only served /nix store + ramfs upper; see the toggle comment below).
#
# It is the NEW exec ABI (039e5f3e: wasm_create_and_run_task / wasm_load_
# executable / wasm_release_task / wasm_serialize_tasks; NO wasm_exec_*), and it
# BOOTS + execs userspace with the forward-ported JS runtime (pc commit
# c6a33dbd: kernel-worker.js/kernel-host.js compile the user binary directly
# from the kernel memory range the new ABI passes).
{ pkgs, kernelSrc, kernelCC, mmu ? false, a2 ? false, debugTrace ? false
, debugNommu ? false }:
pkgs.stdenv.mkDerivation {
  pname =
    if debugNommu then "vmlinux-wasm-debug-nommu"
    else if a2 then "vmlinux-wasm-mmu-a2"
    else if mmu then "vmlinux-wasm-mmu"
    else "vmlinux-wasm";
  version = "7.0-039e5f3e";

  src = kernelSrc;

  patches = [
    # NOTE: the bespoke hvc_wasm console backend (formerly patches 0002/0003) is
    # RETIRED (issue #83). The guest console is now the stock virtio-console
    # driver (CONFIG_VIRTIO_CONSOLE, patch 0019) over 8 single-port virtio-console
    # devices; CONFIG_HVC_WASM is disabled in configurePhase below so the first
    # virtio-console device owns hvc0.
    ./patches/kernel/0004-wasm-pin-user-tasks-single-cpu.patch
    ./patches/kernel/0005-wasm-enlarge-kernel-stack.patch
    # KEEP in both profiles (#131): NOMMU maps whole process images contiguously;
    # MMU still runs the kernel in identity space, and its wasm exec-image cache
    # plus wasm vmalloc implementation use contiguous kernel allocations.
    ./patches/kernel/0006-wasm-force-max-order.patch
    # KEEP in both profiles (#131), 8 KiB -> 4 MiB: NOMMU stacks cannot grow,
    # while MMU demand paging still needs this explicit initial wasm stack/VMA
    # size. The old 8 KiB value overflowed in one musl realpath() call.
    ./patches/kernel/0007-wasm-enlarge-user-stack.patch
    # Toolchain flags moved INTO the kernel source (replacing the fake-llvm argv
    # shim): arch/wasm/Makefile carries the wasm cc + LDFLAGS_vmlinux flags, and
    # three small generic-kbuild guards drop what wasm-ld/llvm-objcopy reject
    # (--build-id/-z noexecstack, --start-group, --set-section-flags/symbol-strip).
    ./patches/kernel/0008-wasm-arch-toolchain-flags.patch
    ./patches/kernel/0009-wasm-skip-buildid-noexecstack.patch
    ./patches/kernel/0010-wasm-link-vmlinux-no-group.patch
    ./patches/kernel/0011-wasm-strip-relocs-section-only.patch
    ./patches/kernel/0012-wasm-vmlinux-o-no-group.patch
    # Wayland Phase 1 (1a): a minimal virtio transport over Wasm host callbacks
    # (drivers/virtio/virtio_wasm.c) + an in-kernel echo self-test that proves
    # the guest<->host vring round-trip AND host->guest used-buffer interrupt
    # delivery via raise_interrupt(). Enabled by CONFIG_VIRTIO_WASM below.
    ./patches/kernel/0013-wasm-virtio-wasm-transport.patch
    # Wayland (idle wake): export wasm_raised_irqs_ptr(cpu) so the JS host can
    # deliver a virtio used-buffer interrupt to a FULLY IDLE guest by replicating
    # raise_interrupt() (OR irq bit + memory.atomic.notify on raised_irqs[cpu])
    # directly on shared memory from the main thread — the owning Worker is parked
    # in arch_cpu_idle()'s wait64 and can't run JS to service an unsolicited event.
    ./patches/kernel/0014-wasm-export-raised-irqs-ptr.patch
    # futex_time64 (422) is the generic 6-arg sys_futex, but userspace invokes it
    # with 4 args (glib's g_cond/g_mutex via g_futex_simple, FUTEX_WAIT/WAKE) →
    # the strictly-typed wasm call_indirect traps on the arity mismatch. A 4-arg
    # sys_wasm32_futex trampoline (mirroring the sys_wasm32_* u64-split overrides)
    # forwards to sys_futex with the requeue args zeroed. Unblocks glib (M3a/GTK).
    ./patches/kernel/0015-wasm-futex-time64-4arg-trampoline.patch
  ] ++ pkgs.lib.optionals (!mmu) [
    # !MMU: a read-only MAP_SHARED file mmap (e.g. libxkbcommon's XKB rules,
    # SQLite mmap, fontconfig) has nothing to share-write, so satisfy it with a
    # private copy when the backing (9p / the served Nix store) can't be mapped
    # directly, instead of failing with -ENODEV. File mmap then works like a
    # normal system — the correct shared fix, NOT a per-package workaround. This
    # edits mm/nommu.c and is deliberately absent from CONFIG_MMU derivations.
    ./patches/kernel/0016-wasm-nommu-ro-shared-mmap-copy.patch
  ] ++ [
    # Squashfs/virtio-blk spike (#43 Task 1): register VW_DEV_BLK (index 3) on
    # the wasm virtio transport so CONFIG_VIRTIO_BLK can drive a squashfs image
    # served via a host-side virtio-blk device (VIRTIO_ID_BLOCK = 2).
    ./patches/kernel/0017-wasm-virtio-blk-device.patch
    # Issue #10 (host<->guest bridge consolidation onto virtio): register
    # virtio-9p channels (VIRTIO_ID_9P = 9) on the wasm virtio transport so the
    # stock mainline 9P-over-virtio transport (CONFIG_NET_9P_VIRTIO) can carry
    # the guest's filesystem mounts, replacing the bespoke trans_cb SAB-ring
    # transport. VW_DEV_9P_ROOT (4, tag "yoreroot") + VW_DEV_9P_NIXCACHE (5, tag
    # "nixcache"); the host serves the tag/feature (runtime/virtio/ninep-device.js).
    ./patches/kernel/0018-wasm-virtio-9p-device.patch
    # Issue #10 (option 2) / #83: register a virtio-console device
    # (VIRTIO_ID_CONSOLE = 3) on the wasm virtio transport so the stock mainline
    # virtio-console driver (CONFIG_VIRTIO_CONSOLE) carries the guest's consoles.
    # This is now the SOLE console path (the bespoke hvc_wasm backend is retired):
    # the transport registers 8 featureless single-port virtio-console devices
    # (VW_DEV_CONSOLE_BASE..+8, host idx 8..15; the host serves each via
    # runtime/virtio/console-device.js), so the stock driver registers hvc0..hvc7
    # SYNCHRONOUSLY at probe (one per pc Terminal window). Single-port (not
    # multiport) because multiport adds its ports async via the control vq, which
    # races init to death on single-CPU wasm boot.
    ./patches/kernel/0019-wasm-virtio-console-device.patch
    # Issue #10 option 3 (the vsock piece): register a virtio-vsock device
    # (VIRTIO_ID_VSOCK = 19) on the wasm virtio transport so the stock mainline
    # virtio-vsock transport (CONFIG_VIRTIO_VSOCKETS riding CONFIG_VSOCKETS)
    # gives the guest→host /Ctl desktop-control bridge a standard AF_VSOCK
    # socket channel. VW_DEV_VSOCK is pinned to host index 7; the host serves
    # the guest CID + drives the rx/tx/event vqs (runtime/virtio/vsock-device.js).
    ./patches/kernel/0020-wasm-virtio-vsock-device.patch
    # #75: a SIGALRM handler installed with SA_RESTART (busybox ping via signal())
    # was never delivered when it interrupted a blocking syscall — the C restart
    # loop in WASM_SYSCALL_N re-entered the syscall before the asm FOOT could run
    # the queued handler, so the syscall hung (one packet then hang). Fix: lift
    # the restart loop to the asm FOOT (entry.S) — deliver the queued handler at
    # the FOOT (the only safe context) and then re-invoke the syscall, so the
    # restart happens AFTER the handler (transparent SA_RESTART, real replies, no
    # -EINTR). In-kernel change only — no host/engine ABI change.
    ./patches/kernel/0021-wasm-sa-restart-deliver-signal.patch
  ] ++ pkgs.lib.optionals (!mmu) [
    # #94: !MMU ramfs can't re-mmap a GROWN file — it allocates one contiguous
    # block at first-map time (size==0) and a later grow only truncate_setsize()s,
    # so mmap() of the grown file fails -ENODEV. libwayland-cursor's cursor-theme
    # wl_shm pool grows as cursors load, so every cursor after the first grow
    # failed ("Unable to load <name> from the cursor theme"). Fix: on a grow of an
    # inode set up for shared mmap, re-allocate a larger contiguous block and copy
    # the data across (only marked inodes; ordinary ramfs growth is unaffected).
    # This edits file-nommu.c and is deliberately absent from CONFIG_MMU builds.
    ./patches/kernel/0022-wasm-nommu-ramfs-regrow-shared-mmap.patch
  ] ++ [
    # Issue #145 (guest audio): register a virtio-snd device (VIRTIO_ID_SOUND =
    # 25) on the wasm virtio transport so the stock mainline virtio-snd driver
    # (sound/virtio/, CONFIG_SND_VIRTIO) gives the guest a sound card —
    # /dev/snd/* appears and ALSA userspace (alsa-lib, libcanberra) works
    # unmodified. VW_DEV_SND is pinned to host index 6 (the previously-unused
    # slot between the 9P channels and vsock); the host serves the stream
    # counts + drives the control/event/tx/rx vqs (runtime/virtio/snd-device.js:
    # one s16 48kHz playback stream, capture out of scope).
    ./patches/kernel/0027-wasm-virtio-snd-device.patch
    # Boot-time wall clock: implement read_persistent_clock64 off the engine's
    # existing wasm_cpu_clock_get_monotonic import (epoch-anchored:
    # performance.timeOrigin + performance.now() ns). Without it CLOCK_REALTIME
    # boots at the 1970 epoch and TLS breaks — every certificate is "not yet
    # valid" (curl 60), so the guest's Cachix substitution fails right after the
    # CA-bundle fix exposed real verification. No new import → no ENGINE_ABI
    # bump; the epoch anchoring of the import is now load-bearing (documented in
    # the patch + at the formula in runtime/kernel-worker.js). Gated by
    # clock-smoke.mjs.
    ./patches/kernel/0028-wasm-persistent-clock.patch
    # #177 (installed NixOS persistence): second virtio-blk at host index 1
    # (VW_DEV_BLK_STATE — reclaims the echo self-test slot) for the RW state
    # disk (/dev/vdb). Seed squashfs stays at VW_DEV_BLK=3 (/dev/vda).
    # ENGINE_ABI 12.
    ./patches/kernel/0029-wasm-virtio-blk-state-device.patch
    # codebutler/pc#2562 (9P-backed Linux guest root): dedicated virtio-9p
    # channels at host indices 16 (VW_DEV_9P_LINUXROOT, tag "linuxroot", RW
    # cache=none) and 17 (VW_DEV_9P_NIXSTORE, tag "nixstore", RO cache=loose),
    # with extended used-buffer IRQs 32/33 disjoint from console config IRQs
    # 24..31. ENGINE_ABI 15.
    ./patches/kernel/0031-wasm-virtio-9p-root-devices.patch
  ] ++ pkgs.lib.optionals mmu [
    # #128 Track A: the CONFIG_MMU=y software-MMU arch layer (applied last).
    ./patches/kernel/0023-wasm-software-mmu.patch
    # #129 Track B: real fork() on the MMU foundation — wasm_fork_current +
    # fork_ctl plumbing through switch_stack/wasm_create_and_run_task
    # (ENGINE_ABI 10). COW isolation needs the A2 checked translate; the A1
    # (populate-everything, unchecked) build carries the export but a fork
    # there would write through shared pages — fork is exercised under a2.
    ./patches/kernel/0026-wasm-mmu-fork.patch
    # #192: a refcounted per-inode cache of the exec image buffer
    # (arch/wasm/mm/exec_image.c). Without it, every single exec of the SAME
    # on-disk binary (an autoconf `configure` loop re-invoking the ~57 MB
    # clang.wasm dozens of times) alloc_pages_exact()s + kernel_read()s a
    # FRESH buffer, and the churn fragments this arch's buddy heap until an
    # alloc fails outright — an Nth-exec cliff. Applied after 0026 (fork
    # needs its own explicit arch_dup_mmap() ref-copy of the cached image,
    # which this patch also adds — see the patch header for the latent
    # fork use-after-free it closes). Kernel-internal only: bin_start/
    # bin_end (now image->buf/image->buf_size) stays a single contiguous
    # kernel byte range from the engine's point of view — no ENGINE_ABI
    # change, no runtime/ edit, no sync-to-pc.sh.
    ./patches/kernel/0030-wasm-mmu-exec-image-cache.patch
  ] ++ pkgs.lib.optionals a2 [
    # #128 A2: drop the A1 full-populate so the checked translate demand-pages.
    ./patches/kernel/0024-wasm-mmu-a2-demand-paging.patch
  ] ++ pkgs.lib.optionals debugTrace [
    # #128 A2 DEBUG: bounded printk trace of the __wasm_mmu_fault path.
    ./patches/kernel/0025-mmu-debug-trace.patch
  ];

  # Guard against silent patch-fuzz corruption of the virtio device enum (the #84
  # nix:true boot regression). Patches 0017-0020 each insert into the same enum +
  # virtio_wasm_transport_init() regions; `patch`'s fuzzy matching can mis-apply a
  # stacked hunk WITHOUT failing the build — which is exactly what dropped the
  # VW_DEV_9P_ROOT/9P_NIXCACHE virtio_wasm_register() calls. Assert the post-patch
  # source is correct; runs in patchPhase (minutes), so a re-fuzz fails fast and
  # loud instead of producing a subtly-broken kernel.
  #
  # Layout (issue #83 + #177): WL=0, BLK_STATE=1 (RW state disk), NET=2,
  # BLK=3 (seed), 9P_ROOT=4, 9P_NIXCACHE=5, SND=6, VSOCK=7, then 8 single-port
  # virtio-console devices at VW_DEV_CONSOLE_BASE=8..15. The console
  # registrations are a `for (i<8) virtio_wasm_register_cfg(VW_DEV_CONSOLE_BASE
  # + i, …)` loop, so the assertion checks VW_DEV_CONSOLE_BASE (the enum + the
  # loop), not a per-device VW_DEV_CONSOLE call.
  postPatch = ''
    vw=drivers/virtio/virtio_wasm.c

    # #131 Slice 3: patch 0007 is shared deliberately. NOMMU needs a hard stack
    # allocation; MMU uses the same constant for the initial grow-down stack VMA.
    grep -qE '^#define[[:space:]]+WASM_STACK_SIZE[[:space:]]+\(1024UL \* PAGE_SIZE\)' \
      fs/binfmt_wasm.c || {
        echo "ERROR: shared 4 MiB wasm user-stack patch 0007 is missing" >&2
        exit 1
      }

    # #131 Slice 3: 0016 and 0022 are supported NOMMU behavior, not MMU source
    # modifications. Assert the patch selection itself because MMU builds do not
    # compile mm/nommu.c or fs/ramfs/file-nommu.c, so a successful kernel build
    # alone cannot prove these patches were actually removed from that profile.
    ${if mmu then ''
      if grep -qF 'read-only MAP_SHARED file mapping has nothing to share-write' mm/nommu.c \
        || grep -qF 'ramfs_nommu_regrow_for_mapping' fs/ramfs/file-nommu.c; then
        echo "ERROR: NOMMU mmap patches 0016/0022 leaked into an MMU kernel source tree" >&2
        exit 1
      fi
    '' else ''
      grep -qF 'read-only MAP_SHARED file mapping has nothing to share-write' mm/nommu.c || {
        echo "ERROR: NOMMU mmap patch 0016 is missing from the NOMMU kernel" >&2
        exit 1
      }
      grep -qF 'ramfs_nommu_regrow_for_mapping' fs/ramfs/file-nommu.c || {
        echo "ERROR: NOMMU ramfs patch 0022 is missing from the NOMMU kernel" >&2
        exit 1
      }
    ''}

    echo "== virtio_wasm.c device enum (post-patch) =="
    awk '/^enum \{/{f=1} f{print} f&&/VW_DEV_COUNT/{exit}' "$vw"
    echo "== virtio_wasm_register() calls (post-patch) =="
    grep -nE 'virtio_wasm_register(_cfg)?\(VW_DEV_' "$vw" || true

    # 1) Every non-console device the host serves MUST keep its registration call.
    for d in VW_DEV_BLK VW_DEV_BLK_STATE VW_DEV_9P_ROOT VW_DEV_9P_NIXCACHE VW_DEV_9P_LINUXROOT VW_DEV_9P_NIXSTORE VW_DEV_SND VW_DEV_VSOCK; do
      grep -q "virtio_wasm_register($d," "$vw" || {
        echo "ERROR: $vw is missing virtio_wasm_register($d, …) — a kernel patch" \
             "(0017-0020, 0027, 0029, 0031) applied with fuzz and dropped a device registration." >&2
        exit 1
      }
    done
    # Echo self-test MUST be gone from the registration path (slot reclaimed).
    if grep -q 'virtio_wasm_register(VW_DEV_ECHO,' "$vw"; then
      echo "ERROR: VW_DEV_ECHO is still registered — patch 0029 should reclaim it" \
           "for VW_DEV_BLK_STATE." >&2
      exit 1
    fi
    # The 8 single-port consoles register via a VW_DEV_CONSOLE_BASE + i loop,
    # using the config-irq-aware variant (terminal resize).
    grep -qE 'virtio_wasm_register_cfg\(VW_DEV_CONSOLE_BASE \+ i,' "$vw" || {
      echo "ERROR: $vw is missing the VW_DEV_CONSOLE_BASE + i console registration" \
           "loop — patch 0019 (console) applied with fuzz." >&2
      exit 1
    }
    # The console resize path (patch 0013): the config-change irq handler + the
    # pinned config-irq base must survive a fuzzy apply, or resize silently dies.
    grep -q 'vw_config_interrupt' "$vw" || {
      echo "ERROR: $vw is missing vw_config_interrupt — patch 0013 config-change" \
           "handler dropped (terminal resize would break)." >&2
      exit 1
    }
    grep -qE 'VW_CONSOLE_CONFIG_IRQ_BASE[[:space:]]+24' "$vw" || {
      echo "ERROR: VW_CONSOLE_CONFIG_IRQ_BASE is not pinned to 24 in $vw" \
           "(must match CONSOLE_CONFIG_IRQ_BASE in runtime/virtio/console-device.js)." >&2
      exit 1
    }

    # 2) Enum order must be ...9P_NIXCACHE(5) < VSOCK(7) < CONSOLE_BASE(8) < COUNT so
    #    the indices match runtime/virtio/console-device.js (CONSOLE_BASE=8) +
    #    kernel-host.js/kernel-worker.js (VW_DEV_VSOCK=7). A fuzzy apply that puts
    #    CONSOLE_BASE before VSOCK is rejected.
    enum=$(awk '/^enum \{/{f=1} f{print} f&&/VW_DEV_COUNT/{exit}' "$vw")
    con=$(printf '%s\n' "$enum" | grep -n 'VW_DEV_CONSOLE_BASE\b' | head -1 | cut -d: -f1)
    vso=$(printf '%s\n' "$enum" | grep -n 'VW_DEV_VSOCK\b' | head -1 | cut -d: -f1)
    if [ -n "$con" ] && [ -n "$vso" ] && [ "$vso" -ge "$con" ]; then
      echo "ERROR: virtio device enum has VW_DEV_CONSOLE_BASE before VW_DEV_VSOCK" \
           "(fuzzy patch apply). VSOCK must be index 7, CONSOLE_BASE index 8." >&2
      exit 1
    fi
    # 3) The explicit pinned indices must match the host engine constants.
    grep -qE 'VW_DEV_BLK_STATE[[:space:]]*=[[:space:]]*1,' "$vw" || {
      echo "ERROR: VW_DEV_BLK_STATE is not pinned to 1 in $vw (must match" \
           "VW_DEV_BLK_STATE in runtime/kernel-worker.js — patch 0029?)" >&2
      exit 1; }
    grep -qE 'VW_DEV_NET[[:space:]]*=[[:space:]]*2,' "$vw" || {
      echo "ERROR: VW_DEV_NET is not pinned to 2 in $vw" >&2; exit 1; }
    grep -qE 'VW_DEV_BLK[[:space:]]*=[[:space:]]*3,' "$vw" || {
      echo "ERROR: VW_DEV_BLK is not pinned to 3 in $vw" >&2; exit 1; }
    grep -qE 'VW_DEV_SND[[:space:]]*=[[:space:]]*6,' "$vw" || {
      echo "ERROR: VW_DEV_SND is not pinned to 6 in $vw (must match VW_DEV_SND in" \
           "runtime/kernel-worker.js / kernel-host.js — patch 0027 applied with fuzz?)" >&2
      exit 1; }
    grep -qE 'VW_DEV_VSOCK[[:space:]]*=[[:space:]]*7,' "$vw" || {
      echo "ERROR: VW_DEV_VSOCK is not pinned to 7 in $vw" >&2; exit 1; }
    grep -qE 'VW_DEV_CONSOLE_BASE[[:space:]]*=[[:space:]]*8,' "$vw" || {
      echo "ERROR: VW_DEV_CONSOLE_BASE is not pinned to 8 in $vw" >&2; exit 1; }
    grep -qE 'VW_DEV_9P_LINUXROOT[[:space:]]*=[[:space:]]*16,' "$vw" || {
      echo "ERROR: VW_DEV_9P_LINUXROOT is not pinned to 16 in $vw (patch 0031?)" >&2; exit 1; }
    grep -qE 'VW_DEV_9P_NIXSTORE[[:space:]]*=[[:space:]]*17,' "$vw" || {
      echo "ERROR: VW_DEV_9P_NIXSTORE is not pinned to 17 in $vw (patch 0031?)" >&2; exit 1; }
    grep -qE 'VIRTIO_WASM_EXT_IRQ_BASE[[:space:]]+32' "$vw" || {
      echo "ERROR: VIRTIO_WASM_EXT_IRQ_BASE is not pinned to 32 in $vw (patch 0031?)" >&2; exit 1; }
    grep -q 'vw->irq = virtio_wasm_irq(dev_index);' "$vw" || {
      echo "ERROR: virtio_wasm_register_cfg is not using virtio_wasm_irq() in $vw (patch 0031?)" >&2; exit 1; }
    echo "virtio_wasm.c device enum + registrations OK (blk/blk-state/9P/linuxroot/nixstore/snd/vsock/8-console present, order correct)"

    # ---- #179 hardening: a host-REJECTED exec image kills the task, not the kernel ----
    #
    # The engine hands the exec'd image to the host at start_thread() ->
    # wasm_load_executable(). If the host cannot run it — e.g. the software-MMU
    # instrumentation pass refuses a binary that does not export __get_tls_base
    # (nix-wasm#179) — the old contract had no way to say so: the JS threw, the
    # rejection surfaced LATER from the promise chain via raise_exception() with no
    # kernel context, and make_task_dead() panicked the whole guest with
    # "Aiee, killing interrupt handler!". One unsupported user binary took down the
    # system.
    #
    # Fix: wasm_load_executable now RETURNS a status (0 = loaded, nonzero =
    # rejected) and start_thread checks it. We are past begin_new_exec() here, so
    # -ENOEXEC is no longer reachable (bprm's point of no return has passed) — the
    # correct Linux response is to kill THIS task, exactly as bprm_execve() does
    # for a late load_binary failure. Skipping _TIF_RELOAD_PROGRAM is the
    # load-bearing half: the engine holds no image, so asking it to reload would
    # crash it instead.
    #
    # WIRE COMPATIBILITY (why this is NOT an ENGINE_ABI bump): only the RETURN TYPE
    # of an existing import changes, no import is added or removed. New kernel +
    # old engine: the JS returns undefined, which ToWebAssemblyValue coerces to 0
    # for an i32 result => "loaded", i.e. exactly today's behaviour. Old kernel +
    # new engine: the import is declared () -> () so wasm discards the returned
    # status => also today's behaviour. Compatible in both directions.
    #
    # Done as substituteInPlace, NOT a patch hunk: patches 0023/0026 already
    # rewrite this very region of process.c (and only under mmu/a2), so a stacked
    # hunk here is exactly the silent fuzzy-apply hazard documented for 0017-0020.
    # Each --replace-fail below is config-INDEPENDENT (it matches text 0023/0026
    # leave alone) and fails the build loudly if the upstream text ever drifts.
    substituteInPlace arch/wasm/include/asm/wasm.h \
      --replace-fail 'extern void wasm_load_executable(' \
                     'extern int wasm_load_executable('

    substituteInPlace arch/wasm/kernel/process.c \
      --replace-fail '#include <linux/printk.h>' \
                     '#include <linux/printk.h>
#include <linux/sched/signal.h>'

    # `wasm_exec_status` is file-scope because under CONFIG_MMU patch 0023 wraps
    # the call in its own `{ … }` block, so a local would not be visible at the
    # check below. Safe: the store and the load are ADJACENT statements of the same
    # start_thread() invocation with no scheduling point between them (and the wasm
    # arch pins user tasks to a single CPU).
    substituteInPlace arch/wasm/kernel/process.c \
      --replace-fail 'void start_thread(struct pt_regs *regs, unsigned long stack_pointer)' \
                     '/* #179: status of the last wasm_load_executable() — see kernel.nix postPatch. */
static int wasm_exec_status;

void start_thread(struct pt_regs *regs, unsigned long stack_pointer)'

    substituteInPlace arch/wasm/kernel/process.c \
      --replace-fail 'wasm_load_executable(current->mm->start_code' \
                     'wasm_exec_status = wasm_load_executable(current->mm->start_code'

    substituteInPlace arch/wasm/kernel/process.c \
      --replace-fail '	/* Reload the program when the current syscall exits. */
	current_thread_info()->flags |= _TIF_RELOAD_PROGRAM;' \
                     '	if (wasm_exec_status) {
		/* #179: the host cannot run this image. Past begin_new_exec()
		 * there is no route back to -ENOEXEC, so kill this task the way
		 * bprm_execve() does after the point of no return. Deliberately
		 * do NOT set _TIF_RELOAD_PROGRAM: there is no loaded image. */
		pr_err("wasm: host rejected exec image for %s[%d]\n",
			current->comm, task_pid_nr(current));
		force_fatal_sig(SIGSEGV);
		return;
	}

	/* Reload the program when the current syscall exits. */
	current_thread_info()->flags |= _TIF_RELOAD_PROGRAM;'

    # Assert all four landed (substituteInPlace --replace-fail already errors on a
    # miss, but pin the RESULT too: a future refactor must not quietly drop the
    # check and go back to panicking the guest).
    grep -q 'wasm_exec_status = wasm_load_executable' arch/wasm/kernel/process.c || {
      echo "ERROR: #179 exec-reject wiring missing (status capture)" >&2; exit 1; }
    grep -q 'force_fatal_sig(SIGSEGV)' arch/wasm/kernel/process.c || {
      echo "ERROR: #179 exec-reject wiring missing (kill on reject)" >&2; exit 1; }
    grep -q 'extern int wasm_load_executable' arch/wasm/include/asm/wasm.h || {
      echo "ERROR: #179 exec-reject wiring missing (return type)" >&2; exit 1; }
    echo "#179 exec-reject wiring OK (wasm_load_executable returns a status; start_thread kills on reject)"
  '' + pkgs.lib.optionalString mmu ''
    # ---- #192 hardening: the exec-image cache must actually be wired in ----
    #
    # Patch 0030 rewrites the SAME fs/binfmt_wasm.c region 0023/0024 own (the
    # CONFIG_MMU exec-image alloc/attach block, and — for 0024 — the exact
    # lines it deletes), which is precisely the silent-fuzzy-apply hazard the
    # 0017-0020 entry above documents: `patch` can mis-apply a stacked hunk
    # here with NO reject and NO error, leaving a kernel that still compiles
    # but silently reverted to one-buffer-per-exec (the #192 regression this
    # patch exists to fix) or, worse, a half-applied mix of old/new field
    # names. Assert the post-patch source unconditionally, in patchPhase,
    # rather than discovering it only via the exec-churn boot smoke.
    echo "== #192 exec-image cache wiring (post-patch) =="

    # 1) The cache lookup/attach must be present in fs/binfmt_wasm.c's
    #    CONFIG_MMU exec path (a fuzzy 0030 apply could drop the insertion
    #    entirely while leaving the surrounding ifdef intact).
    grep -q 'wasm_exec_image_get(' fs/binfmt_wasm.c || {
      echo "ERROR: fs/binfmt_wasm.c is missing the wasm_exec_image_get() lookup" \
           "— patch 0030 applied with fuzz and dropped the cache lookup." >&2
      exit 1; }
    grep -q 'current->mm->context.image = image;' fs/binfmt_wasm.c || {
      echo "ERROR: fs/binfmt_wasm.c is missing the mm->context.image attach" \
           "— patch 0030 applied with fuzz and dropped the cache attach." >&2
      exit 1; }

    # 1b) ORDER matters, not just presence (P1-1/#192 review): the lookup MUST
    #     precede begin_new_exec() — that's what turns a load failure into a
    #     clean execve() == -error instead of the post-point-of-no-return task
    #     kill every other failure past that call needs. A fuzzy apply could
    #     leave both snippets present but reordered (e.g. stacked backwards),
    #     which the presence-only checks above would NOT catch. The first
    #     `ret = begin_new_exec(bprm);` in the file is textually inside the
    #     CONFIG_MMU block (the #else branch's copy comes later in the file),
    #     so comparing line numbers against the FIRST occurrence is sufficient.
    img_get_line=$(grep -n 'wasm_exec_image_get(' fs/binfmt_wasm.c | head -1 | cut -d: -f1)
    begin_exec_line=$(grep -n 'ret = begin_new_exec(bprm);' fs/binfmt_wasm.c | head -1 | cut -d: -f1)
    if [ -z "$img_get_line" ] || [ -z "$begin_exec_line" ] || [ "$img_get_line" -ge "$begin_exec_line" ]; then
      echo "ERROR: fs/binfmt_wasm.c does not call wasm_exec_image_get() BEFORE" \
           "begin_new_exec() — patch 0030 applied with fuzz and reordered the" \
           "cache lookup past bprm's point of no return (img_get_line=$img_get_line," \
           "begin_exec_line=$begin_exec_line)." >&2
      exit 1
    fi

    # 2) No bare alloc_pages_exact() may remain in binfmt_wasm.c: the ONLY
    #    allocator of exec-image buffers is now arch/wasm/mm/exec_image.c's
    #    cache (a per-exec alloc_pages_exact() back in binfmt_wasm.c is
    #    exactly the one-buffer-per-exec regression #192 exists to remove,
    #    and a fuzzy revert could reintroduce it silently).
    if grep -q 'alloc_pages_exact' fs/binfmt_wasm.c; then
      echo "ERROR: fs/binfmt_wasm.c still calls alloc_pages_exact() directly" \
           "— the exec-image cache (arch/wasm/mm/exec_image.c) must be the" \
           "ONLY allocator; patch 0030 did not fully replace the old block." >&2
      exit 1
    fi

    # 3) The fork use-after-free fix: arch_dup_mmap() must take an explicit
    #    reference on the child's copy of the cached image (mmu_context.h).
    grep -q 'arch_dup_mmap arch_dup_mmap' arch/wasm/include/asm/mmu_context.h || {
      echo "ERROR: arch/wasm/include/asm/mmu_context.h is missing the explicit" \
           "arch_dup_mmap() override — patch 0030 applied with fuzz; a forked" \
           "child would silently go back to the #192 fork use-after-free." >&2
      exit 1; }
    grep -q 'wasm_exec_image_ref(oldmm->context.image)' arch/wasm/include/asm/mmu_context.h || {
      echo "ERROR: arch_dup_mmap() is not taking a reference on the parent's" \
           "cached exec image — patch 0030 applied with fuzz." >&2
      exit 1; }

    # 4) The shrinker must be registered — best-effort BACKGROUND reclaim only
    #    (the synchronous evict-and-retry on an alloc failure, and the
    #    insert-time byte cap, are what actually bound this cache; see the
    #    file-level design comment in arch/wasm/mm/exec_image.c). Still a real
    #    regression if a fuzzy apply drops it.
    grep -q 'shrinker_register' arch/wasm/mm/exec_image.c || {
      echo "ERROR: arch/wasm/mm/exec_image.c is missing shrinker_register()" \
           "— patch 0030 applied with fuzz and dropped the reclaim path." >&2
      exit 1; }

    echo "#192 exec-image cache wiring OK (lookup precedes begin_new_exec," \
         "no bare alloc_pages_exact in binfmt_wasm.c, arch_dup_mmap ref-copy" \
         "present, shrinker registered)"
  '';

  nativeBuildInputs = [
    pkgs.gnumake
    pkgs.bison
    pkgs.flex
    pkgs.bc
    pkgs.python3
    pkgs.perl
    pkgs.rsync
    pkgs.gcc
    kernelCC
  ];

  # kbuild resolves CC=clang, AR=llvm-ar, OBJCOPY=llvm-objcopy, … from LLVM=<dir>/
  # (the symlink farm). CROSS_COMPILE=wasm32-unknown-unknown- makes kbuild pass
  # --target=wasm32-unknown-unknown (a triple clang accepts). HOSTCC=gcc keeps the
  # native host tools (fixdep, kallsyms) on the build platform; HOSTLD defaults to
  # the farm's ld.lld (ELF — fine for host ELF). LD is overridden to wasm-ld: lld
  # dispatches on argv[0], and the default LLVM= LD=ld.lld is the ELF driver, which
  # can't link the wasm target objects — wasm-ld is the wasm driver.
  makeFlags = [
    "ARCH=wasm"
    "O=build"
    "LLVM=${kernelCC}/bin/"
    "LD=${kernelCC}/bin/wasm-ld"
    "HOSTCC=gcc"
    "CROSS_COMPILE=wasm32-unknown-unknown-"
    # scripts/Makefile.clang hardcodes CLANG_TARGET_FLAGS_wasm := wasm-linux-musl,
    # which clang REJECTS (wasm needs wasm32). Override it (command-line wins over
    # the Makefile :=) to the triple clang accepts; arch/wasm/Makefile re-adds the
    # -D__linux__/__unix__ the bare triple drops. (No patch to the generic file.)
    "CLANG_TARGET_FLAGS_wasm=wasm32-unknown-unknown"
  ];

  # Fixed identity so the build is deterministic (kbuild otherwise embeds the
  # builder's user/host/timestamp into the kernel).
  KBUILD_BUILD_USER = "nix";
  KBUILD_BUILD_HOST = "nix-wasm";
  KBUILD_BUILD_TIMESTAMP = "Thu Jan  1 00:00:00 UTC 1970";

  enableParallelBuilding = true;

  configurePhase = ''
    runHook preConfigure

    # The kernel ships scripts with `#!/usr/bin/env …` shebangs the sandbox
    # has no /usr/bin/env for; rewrite them to absolute store paths.
    patchShebangs scripts

    make $makeFlags wasm32_nommu_defconfig

    # build.sh configure_kernel() toggle set + overlayfs (installer fallback) +
    # EXT2/EXT4 for the RW state disk (#177 G1). After install, /nix mounts
    # directly from /dev/vdb (ext2); the ramfs-overlay path remains only for
    # seed-only / recovery boots without a state disk.
    # NOMMU caveat: CONFIG_TMPFS depends on CONFIG_SHMEM and mainline gates SHMEM
    # behind MMU, so olddefconfig SILENTLY DROPS both here — we request them
    # anyway (harmless; auto-enables if a future MMU/EXPERT change allows tmpfs).
    # CONFIG_OVERLAY_FS itself compiles cleanly on this NOMMU kernel.
    bash ./scripts/config --file build/.config \
      `# 9P rides the stock mainline 9P-over-virtio transport (NET_9P_VIRTIO) on` \
      `# the virtio_wasm transport (patch 0018) — the guest looks like a standard` \
      `# virtualized Linux at the 9P layer. The bespoke trans_cb (NET_9P_CB)` \
      `# SAB-ring transport it replaced is gone (#10).` \
      --enable CONFIG_NET --enable CONFIG_NET_9P \
      --enable CONFIG_NET_9P_VIRTIO --enable CONFIG_9P_FS \
      --enable CONFIG_9P_FS_POSIX_ACL --enable CONFIG_9P_FS_SECURITY \
      --enable CONFIG_DEVTMPFS --enable CONFIG_DEVTMPFS_MOUNT \
      --enable CONFIG_FILE_LOCKING \
      `# The guest's hostname from the first process on (uname -n, the shell` \
      `# prompt), with no boot-time sethostname step. Default was "(none)".` \
      --set-str CONFIG_DEFAULT_HOSTNAME yorenix \
      `# Wayland Phase 1 (1a/1b): virtio core + the Wasm host-callback transport` \
      `# (patch 0013), its 2-vq echo self-test, and the virtio_wl driver` \
      `# (/dev/wl0). VIRTIO/VIRTIO_MENU are off in wasm32_nommu_defconfig; turn` \
      `# them on so virtio.c/virtio_ring.c build, then enable our transport +` \
      `# drivers. No DMA layer is needed — the transport withholds` \
      `# VIRTIO_F_ACCESS_PLATFORM so vring uses identity nommu offsets.` \
      --enable CONFIG_VIRTIO --enable CONFIG_VIRTIO_MENU --enable CONFIG_VIRTIO_WASM \
      `# #177: echo self-test slot (host index 1) is reclaimed for VW_DEV_BLK_STATE.` \
      --disable CONFIG_VIRTIO_WASM_ECHO --enable CONFIG_VIRTIO_WL \
      `# Issue #10 (option 2) / #83: stock mainline virtio-console driver` \
      `# (drivers/char/virtio_console.c) over the virtio_wasm transport` \
      `# (patch 0019) is the guest's SOLE console. The transport registers 8` \
      `# featureless single-port virtio-console devices (VW_DEV_CONSOLE_BASE..+8,` \
      `# host idx 8..15); each takes the SYNCHRONOUS non-multiport probe path so the` \
      `# driver registers hvc0..hvc7 (one per Terminal window) before init runs —` \
      `# multiport adds ports async via the control vq and races init to death on` \
      `# single-CPU wasm boot. CONFIG_VIRTIO_CONSOLE selects HVC_DRIVER and depends` \
      `# on VIRTIO + TTY.` \
      --enable CONFIG_VIRTIO_CONSOLE \
      `# Issue #83: retire the bespoke hvc_wasm backend (patches 0002/0003 dropped).` \
      `# Disabling it removes its device_initcall (which else claimed hvc0 and the` \
      `# wasm_driver_hvc_* host imports), so virtio-console's first console port` \
      `# becomes hvc0 and carries 'console=hvc'. HVC_DRIVER stays on (selected by` \
      `# VIRTIO_CONSOLE above), so the hvc framework remains for virtio-console.` \
      --disable CONFIG_HVC_WASM \
      `# Guest networking (Phase 1): stock drivers/net/virtio_net.c over the` \
      `# virtio_wasm transport (dev 2, VW_DEV_NET), IPv4+ICMP, and AF_PACKET raw` \
      `# sockets (busybox udhcpc/ping). CONFIG_NET is already on above.` \
      `# CONFIG_NETDEVICES is the gate: drivers/net/Kconfig wraps VIRTIO_NET in` \
      `# 'if NETDEVICES', so olddefconfig SILENTLY DROPS VIRTIO_NET without it.` \
      --enable CONFIG_NETDEVICES \
      --enable CONFIG_VIRTIO_NET \
      --enable CONFIG_INET --enable CONFIG_PACKET \
      --enable CONFIG_SCHED_STACK_END_CHECK \
      `# KEEP in both profiles (#131). MAX_ORDER=15 is a 128MB max buddy block;` \
      `# order 16 provides 256MB. NOMMU needs one contiguous allocation for a` \
      `# process image and for nix-env's ~134MB NAR extraction allocation. MMU` \
      `# removes USER virtual contiguity, but not KERNEL physical contiguity:` \
      `# patch 0023 implements wasm vmalloc with kmalloc, and patch 0030 keeps` \
      `# each engine-readable wasm exec image in one alloc_pages_exact buffer.` \
      `# Lowering the order for MMU therefore recreates the large-exec failure.` \
      `# Kconfig permits 10..17; 16 is the shared tested value.` \
      --set-val CONFIG_ARCH_FORCE_MAX_ORDER 16 \
      `# Boot RAM: arch/wasm head.S grows the wasm Memory to CONFIG_BOOT_MEM_PAGES` \
      `# (64KiB pages) and that becomes the kernel's physical RAM. The default` \
      `# 0x2000 = 512MiB is too tight for in-guest compilation: exec'ing the 57MB` \
      `# clang.wasm needs a single contiguous mmap, and the cc wrapper's sysroot` \
      `# unpack fragments the NOMMU buddy allocator below 57MB first (only 4 order-15` \
      `# blocks at 512MiB, all spoiled). 0x4000 = 1GiB doubles the order-15 block` \
      `# count so a contiguous 57MB survives. 0x7000 = 1.75GiB: GTK apps that map a` \
      `# large window allocate an order-11 (8MB) GFP_HIGHUSER wl_shm buffer, and after` \
      `# the served /nix closure + glib/gdk init fragment the heap below 8MB, that mmap` \
      `# fails ("page allocation failure: order:11") → no window (gtk3-widget-factory).` \
      `# 0x7FFF = 1.99GiB (max under setup.c's 0x80000000/2GiB positive-address limit).` \
      `# KEEP in both profiles (#131): NOMMU needs fragmentation headroom; MMU still` \
      `# stores engine-readable exec images in contiguous kernel RAM (with a 160MB` \
      `# idle-cache cap) and implements wasm vmalloc via contiguous kmalloc. With` \
      `# MAX_ORDER=16, both need enough physical RAM to leave a 256MB buddy region` \
      `# after boot + squashfs load. 0x7FFF is the shared boot-verified safe maximum.` \
      --set-val CONFIG_BOOT_MEM_PAGES 0x7FFF \
      `# CONFIG_TMPFS_XATTR defaults to n in Linux fs/Kconfig. Without it, tmpfs` \
      `# has no xattr handlers, so overlayfs over a tmpfs upperdir falls back to` \
      `# noxattr=true and returns -EIO from ovl_clear_empty()->ovl_set_opaque()` \
      `# whenever a non-empty lowerdir directory is unlinked or replaced.` \
      --enable CONFIG_SHMEM --enable CONFIG_TMPFS --enable CONFIG_TMPFS_XATTR --enable CONFIG_OVERLAY_FS \
      `# Squashfs/virtio-blk spike (#43 Task 1): block layer + virtio-blk driver +` \
      `# squashfs filesystem (with ZSTD decompression). CONFIG_BLOCK is the gate for` \
      `# CONFIG_VIRTIO_BLK (drivers/block/Kconfig is wrapped in 'if BLOCK'), so both` \
      `# must be enabled or olddefconfig silently drops VIRTIO_BLK.` \
      `# CONFIG_MISC_FILESYSTEMS is the gate for CONFIG_SQUASHFS (fs/Kconfig wraps` \
      `# squashfs in 'if MISC_FILESYSTEMS'); wasm32_nommu_defconfig explicitly sets it` \
      `# to 'n', so olddefconfig silently drops SQUASHFS without this enable.` \
      --enable CONFIG_BLOCK \
      --enable CONFIG_VIRTIO_BLK \
      --enable CONFIG_MISC_FILESYSTEMS \
      --enable CONFIG_SQUASHFS \
      --enable CONFIG_SQUASHFS_ZSTD \
      --enable CONFIG_ZSTD_DECOMPRESS \
      `# #177 G1: writable block-backed FS for the installed /nix on /dev/vdb.` \
      `# EXT2 is the format busybox mkfs.ext2 writes; EXT4 mounts it (and is` \
      `# the upgrade path). JBD2 comes along with EXT4.` \
      --enable CONFIG_EXT2_FS \
      --enable CONFIG_EXT4_FS \
      --enable CONFIG_JBD2 \
      `# Issue #10 option 3: AF_VSOCK + the stock virtio-vsock transport` \
      `# (net/vmw_vsock/virtio_transport.c) on the virtio_wasm transport (patch` \
      `# 0020, VW_DEV_VSOCK=7, VIRTIO_ID_VSOCK=19) — a standard socket channel` \
      `# for the guest→host /Ctl bridge. CONFIG_VSOCKETS is the AF_VSOCK core;` \
      `# CONFIG_VIRTIO_VSOCKETS is the guest driver (it selects` \
      `# CONFIG_VIRTIO_VSOCKETS_COMMON automatically). CONFIG_VSOCKETS depends on` \
      `# CONFIG_NET (already on above); CONFIG_VIRTIO_VSOCKETS depends on both` \
      `# CONFIG_VSOCKETS and CONFIG_VIRTIO (both on above), or olddefconfig` \
      `# silently drops the driver.` \
      --enable CONFIG_VSOCKETS \
      --enable CONFIG_VIRTIO_VSOCKETS \
      --enable CONFIG_VIRTIO_VSOCKETS_COMMON \
      `# Issue #145: guest audio — ALSA core + the stock virtio-snd driver` \
      `# (sound/virtio/, patch 0027, VW_DEV_SND=6, VIRTIO_ID_SOUND=25).` \
      `# CONFIG_SOUND is the gate (depends on HAS_IOMEM — default y on wasm);` \
      `# CONFIG_SND is the ALSA core; CONFIG_SND_VIRTIO selects SND_PCM +` \
      `# SND_JACK (+ SND_TIMER via SND_PCM) automatically. OSS emulation stays` \
      `# off (defaults). CONFIG_SND_VIRTIO depends on SOUND+SND+VIRTIO, so all` \
      `# three must be enabled or olddefconfig silently drops the driver —` \
      `# asserted below like CONFIG_MMU.` \
      --enable CONFIG_SOUND \
      --enable CONFIG_SND \
      --enable CONFIG_SND_PCM \
      --enable CONFIG_SND_VIRTIO

    ${pkgs.lib.optionalString mmu ''
      # #128: enable the software MMU + disable binfmt_elf (the guest execs wasm).
      bash ./scripts/config --file build/.config \
        --enable CONFIG_MMU \
        --disable CONFIG_BINFMT_ELF
    ''}

    ${pkgs.lib.optionalString debugNommu ''
      # Worker #7, xchat-irc-setup spawn-corruption investigation: the NOMMU
      # allocator (mm/nommu.c) hands out real physical pages via
      # alloc_pages_exact() per vm_mmap() (do_mmap_private) — each mapping's
      # region is tracked in a global rb-tree (nommu_region_tree). If the
      # buddy allocator or the region tree ever hands out / links a region
      # that overlaps a still-live mapping, that's a genuine kernel bug that
      # would look EXACTLY like "the child's data_start collided with the
      # parent's live .data" (the real Xvfb Popen()->posix_spawn() symptom).
      # CONFIG_DEBUG_NOMMU_REGIONS (upstream, mm/nommu.c
      # validate_nommu_regions()) BUG()s the instant an overlapping region is
      # inserted/removed from that tree — i.e. it turns a silent memory
      # stomp into a loud, addressed panic at the exact do_mmap() call that
      # caused it, with a backtrace. CONFIG_DEBUG_VM adds the generic mm
      # assertions (page ref-count sanity etc.) as a second net.
      bash ./scripts/config --file build/.config \
        --enable CONFIG_DEBUG_NOMMU_REGIONS \
        --enable CONFIG_DEBUG_VM \
        --enable CONFIG_DEBUG_KERNEL
    ''}

    make $makeFlags olddefconfig

    # #131 Slice 3: these are intentional shared-profile invariants, not NOMMU
    # leftovers. Assert after olddefconfig so a Kconfig dependency/default change
    # cannot silently shrink the physical-memory envelope.
    grep -qE '^CONFIG_ARCH_FORCE_MAX_ORDER=16$' build/.config \
      || { echo "ERROR: CONFIG_ARCH_FORCE_MAX_ORDER must remain 16" >&2; exit 1; }
    grep -qE '^CONFIG_BOOT_MEM_PAGES=(0x7[Ff][Ff][Ff]|32767)$' build/.config \
      || { echo "ERROR: CONFIG_BOOT_MEM_PAGES must remain 0x7FFF" >&2; exit 1; }

    # #260: keep 100 Hz timer tick (arch/wasm defaults CONFIG_HZ=100 and does
    # not source kernel/Kconfig.hz; guard against an upstream change flipping to
    # Kconfig.hz's 250 Hz default, which trynix measured ~8.5% slower).
    grep -qE '^CONFIG_HZ=100$' build/.config \
      || { echo "ERROR: CONFIG_HZ must remain 100 (#260)" >&2; exit 1; }

    # #260: Netfilter conntrack stays disabled (0 bytes of hash table RAM).
    # If CONFIG_NF_CONNTRACK is ever enabled, cap hashsize=1024 (~512 KiB saved).
    if grep -qE '^CONFIG_NF_CONNTRACK=[ym]$' build/.config; then
      echo "ERROR: CONFIG_NF_CONNTRACK is unexpectedly enabled (#260)" >&2
      exit 1
    fi

    # Issue #145: a silently-dropped CONFIG_SND_VIRTIO would ship a kernel with
    # no sound card and nothing would fail until the snd smoke — fail here.
    grep -qE "^CONFIG_SND_VIRTIO=y" build/.config \
      || { echo "ERROR: CONFIG_SND_VIRTIO did not stick (olddefconfig dropped it" \
                "— check the CONFIG_SOUND/CONFIG_SND gates)" >&2; exit 1; }

    grep -qxF 'CONFIG_DEFAULT_HOSTNAME="yorenix"' build/.config \
      || { echo "ERROR: CONFIG_DEFAULT_HOSTNAME did not stick" >&2; exit 1; }

    # codebutler/pc#2562: 9P2000.L root + POSIX ACL & security xattrs must stick.
    for c in NET_9P NET_9P_VIRTIO 9P_FS 9P_FS_POSIX_ACL 9P_FS_SECURITY; do
      grep -qE "^CONFIG_$c=y" build/.config \
        || { echo "ERROR: CONFIG_$c did not stick (olddefconfig dropped it)" >&2; exit 1; }
    done

    # #177 G1: writable FS on virtio-blk — EXT2 (mkfs.ext2) + EXT4 must stick.
    grep -qE "^CONFIG_EXT2_FS=y" build/.config \
      || { echo "ERROR: CONFIG_EXT2_FS did not stick (olddefconfig dropped it)" >&2; exit 1; }
    grep -qE "^CONFIG_EXT4_FS=y" build/.config \
      || { echo "ERROR: CONFIG_EXT4_FS did not stick (olddefconfig dropped it)" >&2; exit 1; }
    # Echo slot must stay disabled (reclaimed for VW_DEV_BLK_STATE).
    grep -qE "^# CONFIG_VIRTIO_WASM_ECHO is not set|^CONFIG_VIRTIO_WASM_ECHO=n" build/.config \
      || { echo "ERROR: CONFIG_VIRTIO_WASM_ECHO must stay disabled (#177)" >&2; exit 1; }

    ${pkgs.lib.optionalString mmu ''
      grep -qE "^CONFIG_MMU=y" build/.config \
        || { echo "ERROR: CONFIG_MMU did not stick" >&2; exit 1; }
      grep -qE "^CONFIG_TMPFS=y" build/.config \
        || { echo "ERROR: CONFIG_TMPFS did not stick" >&2; exit 1; }
      grep -qE "^CONFIG_TMPFS_XATTR=y" build/.config \
        || { echo "ERROR: CONFIG_TMPFS_XATTR did not stick (required for tmpfs-backed overlayfs upperdir)" >&2; exit 1; }
    ''}

    ${pkgs.lib.optionalString debugNommu ''
      grep -qE "^CONFIG_DEBUG_NOMMU_REGIONS=y" build/.config \
        || { echo "ERROR: CONFIG_DEBUG_NOMMU_REGIONS did not stick (depends on" \
                  "DEBUG_KERNEL && !MMU — check the mmu flag isn't also set)" >&2; exit 1; }
    ''}

    runHook postConfigure
  '';

  buildPhase = ''
    runHook preBuild
    make $makeFlags -j$NIX_BUILD_CORES vmlinux
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp build/vmlinux $out/vmlinux.wasm
    runHook postInstall
  '';

  dontFixup = true;
  dontStrip = true;

  # nix-wasm#202 PR-1: the process-model coherence marker. A NOMMU (mmu=false,
  # a2=false) kernel pairs ONLY with the "nommu-spawn" guest, whose ordinary
  # programs use posix_spawn and never import the fork seam; the A2 kernel
  # (a2=true
  # — demand paging + COW, patches 0023/0024/0026) pairs ONLY with the
  # real-fork "mmu-fork" guest (musl-fork + the busybox-fork / nix-wasm
  # realFork binaries) — booting the wrong pairing corrupts the guest's own
  # memory model (the parent's address space under a NOMMU kernel has no
  # per-process page table for a forked child to diverge into; see
  # docs/superpowers/notes/2026-08-05-mmu-phase1-parity-plan.md). `passthru`
  # is nixpkgs' documented "attach metadata without touching the derivation"
  # mechanism — stdenv.mkDerivation strips it before building the actual
  # derivation attrs, so this does NOT change vmlinux.wasm's content or store
  # path. Consumed by userspace/toplevel.nix's + linux-image.nix's coherence
  # asserts.
  #
  # A1 (mmu=true, a2=false — CONFIG_MMU without demand paging/COW, `.#kernel-
  # mmu`) is DELIBERATELY its own third string, "mmu-a1", never "mmu-fork":
  # Track B's real fork() needs A2's demand-paging + copy-on-write to give a
  # forked child a genuinely private, diverging address space (see the #202
  # PR-1 review that caught this) — A1 alone cannot back a real-fork
  # userspace. Mapping A1 to "mmu-fork" would make an A1+fork-userspace
  # pairing PASS the coherence check while still being invalid; a distinct
  # string makes that pairing fail loudly instead, exactly like NOMMU+fork
  # does. In practice A1 is never paired with busybox/initramfs/squashfs at
  # all — `.#mmu-init` (a standalone fixture, mmu-smoke.mjs) is its only
  # consumer, not this toplevel/linux-image chain — so "mmu-a1" is currently
  # unreachable from any real coherence check; it exists so that if a future
  # change ever DOES wire A1 into that chain, it fails instead of silently
  # matching "mmu-fork".
  passthru.processModel =
    if a2 then "mmu-fork"
    else if mmu then "mmu-a1"
    else "nommu-spawn";
}
