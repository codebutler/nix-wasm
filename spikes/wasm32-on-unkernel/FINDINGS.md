# One unkernel with aarch64 and native wasm32 processes

**Viable on a single CPU.** I built unkernel from source, added a Linux binary-format handler and exec'd an unchanged nix-wasm command and the repo's static BusyBox from an aarch64 shell. The Wasm engine executed their instructions. Linux supplied their PID, parent, VMAs, file descriptors, pipe, blocking/wakeup and default signal action. A Wasm shell exec’d an aarch64 shell with the same PID. A sleeping Wasm reader accepted bytes from aarch64, and the shell reaped a second reader killed by SIGTERM. The performance result is mixed. Native getppid took 31 ns, but a 1 MiB checksum took 53.2 ms versus 14.4 ms under kwemu. This is enough to pursue a shared-memory backend and measure the cost of its memory translation. I would keep Yore's current engine as the default until the native backend passes a return-twice fork, caught signals and a representative workload comparison. I did not test SMP, snapshots or the prebuilt nixpkgs catalog.

## Revisions and terminology

nix-wasm `be9782549c82e5ace12febc432b58da8413a0731`, unkernel `3729b2e6e7dd06477c73a4976c521ef72c12524f`, Linux stable `7595a62d45ee1a2297eafa5f2ef5d0a45142d84d` plus that checkout's `kernel/patches/linux/series`. Paths beginning with `fs/` and `arch/` below refer to the **applied Linux tree**, before the spike patch. File names without a directory in a table row are relative to the preceding directory in that row, except that kernel assembly and trap files are in `arch/wasm/kernel/`. Unkernel keeps its emulator in `src/` and the architecture in its patch series. nix-wasm's runtime sources in this revision have the extension `.ts`. The quick-test kernel came from npm `unkernel@0.2.0-261128-df6d726`, SHA-256 `820bc1d4e6d38f09b4e258de42278f5e02d3bb4ab694961163f8dffc9e4e9f12` for `dist/unkernel.wasm`. The SDK and rebuilt guest helper were from the pinned checkout. [Upstream tree](https://github.com/pithings/unkernel/tree/3729b2e6e7dd06477c73a4976c521ef72c12524f) · [Kernel tree assembly](https://github.com/pithings/unkernel/blob/3729b2e6e7dd06477c73a4976c521ef72c12524f/kernel/build.sh#L186)

## What exec runs today

| Step | Code path and state |
|---|---|
| Existing nix-wasm | `fs/binfmt_wasm.c` allocates the image and virtual layout. Patch `patches/kernel/0030-wasm-mmu-exec-image-cache.patch:103` describes the refcounted image lifetime. `runtime/kernel-worker.ts:1257` receives image bytes, data/table bases and pgd, instruments at exec and instantiates with the kernel Memory, a user table, stack and TLS globals (`:1814`). It runs deferred memory initialization then fresh-exec relocations (`:2152`). The musl veneers pass SP, TP, number, arguments to typed kernel exports (`patches/musl/0000-harness-wasm-arch.patch:1389`, `runtime/kernel-worker.ts:196`). Workers hand off the serialization lock (`runtime/kernel-host.ts:322`). MMU uses 0023/0024 demand paging, 0026 COW plus copyable asyncify state (`runtime/asyncify.ts:52`, `kernel-worker.ts:2222`), and 0021 signal restart. Ordinary binaries use clone-with-function/posix_spawn. NOMMU keeps the shared flat arena. |
| Unkernel ELF selection | The aarch64 shell's SVC enters Linux. `fs/exec.c:1900,1870,1814,1763` constructs the bprm and iterates registered formats, following an interpreter if returned. `fs/binfmt_elf.c:2127` registers ELF. Its load function at `:829` checks architecture at `:859` against EM_AARCH64 and ELFCLASS64 (`arch/wasm/include/asm/elf.h:24,27`). It commits the exec at `:1010`, maps PT_LOAD segments, maps PT_INTERP for a dynamic ELF at `:1254`, builds argc/argv/envp/auxv at `:1296`, and sets the initial PC and SP at `:1376`. The dynamic linker itself runs under kwemu. |
| Return to user | `arch/wasm/kernel/process.c:464` clears user registers and installs the PC/SP. A new task starts at `entry.S:153`, `process.c:369,409`. A successful exec in an existing task returns through its existing loop with the new registers. `traps.c:145,200` enters kwemu with the CPU and the task's register file. `arch/wasm/mm/tlb.c:126` switches address spaces. `src/a64/run.zig:54,129,172` exports the C ABI and selects the decoded tier. `src/a64/tier.zig:242,268` shows SVC retirement and the tier loop. |
| Syscalls and signals | `include/kw_emu.h:93,107` defines registers and the syscall exit event. PC is already past SVC. `arch/wasm/kernel/traps.c:56,85,233` saves x0, takes the syscall number from x8, runs Linux entry work, dispatches the arch table and runs exit work. The result lives in x0 when kwemu next reads the same pt_regs. `arch/wasm/kernel/Makefile.syscalls:3` selects the arm64 ABI. Fault, budget, single-step and IRQ events also exit kwemu. `signal.c:143,213,259` saves/restores arm64 signal frames and arranges handler execution. |
| Scheduling and JIT | `entry.S:29,56` calls imported `wasm_switch_to`. `js/core/kernel.ts:1155,1354` parks a Promise resolver under the task address, resumes and deletes the resolver for an existing task, or starts a fresh promising `ret_from_fork`. A dead stack is dropped. SMP instantiates another kernel per CPU on shared RAM. Migration is possible where the live engine stack can be discarded and the task restarted (`.agents/kernel/smp.md:42`). Separately `src/emu/jitcore.zig:125,253,1384` probes caps and asks to compile an emitted block. `js/core/jit.ts:291,334,340,367` synchronously compiles, instantiates with that CPU's memory/table, installs the block's typed export in a reserved slot and restores the original on free. JIT failure leaves the interpreter available. |
| WASI | `guest/base/rootfs/usr/lib/kw/rc:53` registers the eight-byte Wasm v1 magic with binfmt_misc and the P (preserve argv[0]) flag. `fs/binfmt_misc.c:621,676,1675` selects the interpreter, which the ELF loader then runs as the same Linux task. `guest/src/kwwasi.c:1398,1544` connects to host CID on vsock 1021 and sends module identity, arguments, env and preopens, transferring bytes when needed. `js/core/wasi-exec.ts:595,844` checks WASI imports and manages the program. `js/core/wasi-program.ts:521,538,571` instantiates in a worker and runs _start. File calls round-trip via SAB/Atomics or JSPI messages to the guest helper (`kwwasi.c:875,1435`). Killing the interpreter closes its link. Restoring a snapshot loses a live WASI worker (`.agents/status.md:16`). |

## What the prototypes did

**Native binfmt, built into Linux 7.3.4.** `native-entry.patch` adds `arch/wasm/kernel/binfmt_probe.c`. Before committing exec it streams the image a page at a time and compares all bytes with the one fixture admitted for that boot. The output of the normal cross-compiler is what the guest opens. A separately prepared host module contains that image's rewritten loads/stores. An initial version requesting one kernel allocation for a multi-MiB BusyBox returned ENOMEM. Comparing one page at a time fixed it. In the tree with the spike patch applied, see `arch/wasm/kernel/binfmt_probe.c:86,127,140,153` and `arch/wasm/kernel/traps.c:115,127,162,348`.

The loader commits the exec, builds a bounded ILP32 argc/argv/envp/auxv in the new mm from the real Linux bprm, and marks the mm with `set_binfmt`. Its UP return-to-user branch selects native startup instead of `kw_run`. `prepare-direct.mjs` forces the repo's checked out-of-line translation path and replaces its address walker with unkernel's `kw_user_addr`. The instance imports the same physical Memory as the kernel. It gets a private Wasm table and stack global, runs deferred data init, relocations, early TLS init and constructors, then enters musl's `_start`. The original executable and BusyBox never import a host substitute for getppid. The tiny command checks its actual argv and environment before measuring.

`direct.mjs` binds the zero-argument syscall veneer directly to a typed Wasm kernel export. The tested calls enter `do_syscall`, including normal Linux syscall entry and exit work. An adapter for pointer-bearing calls widens the arguments and can suspend across a kernel task switch with JSPI. Exit returns to the kernel and runs `exit_group`. The native image has its own Linux mm. For execve the kernel adapter widens both ILP32 pointer vectors before calling Linux. Success unwinds the old Wasm continuation, and a change to the task’s self_exec_id makes the kernel dispatch the new image. A Wasm shell exec’d the base aarch64 shell with the same PID, and another exec’d a fresh Wasm BusyBox instance. BusyBox `ls` traversed the guest filesystem, and `sh -c` executed a builtin; a missing wait syscall still produced a diagnostic. A shell outside the Wasm process could wait and retrieve its exit status.

**Scope of this loader.** One exact image per boot, a fixed low address range and private table size, up-front faulting of 9 MiB, single thread, no dynamic libraries, a bounded syscall set. It trusts the offline transformed fixtures. Hard-coded bases work for these images. A general loader must size segments, tables, stack, mappings and pointer arrays from validated metadata, and independently validate the transformation before exposing kernel Memory. An address rejected by the walker currently traps the Wasm instance. There is no native SIGSEGV delivery. The C uaccess walker can fault pages in, but a slow fault that itself sleeps needs a suspendable memory-access path. Return through ordinary syscall entry/exit alone does not establish native signal frames, ptrace semantics, CPU budget charging or safe snapshotting.

**Two controls.** `unkernel-proxy.patch` extends the WASI service with the wasm32-Linux veneers and a few typed RPCs. The program stays in its own Memory and the aarch64 interpreter task issues each real kernel operation. `loader.c` plus the optional packaged-kernel edit in `prepare-direct.mjs` instead try shared Memory inside an ELF starter's private arch syscall 244. This second path helped isolate MMU and crt issues before the native binfmt existed. The source-built kernel uses neither the starter nor syscall 244.

### Recorded guest output

From the source-built kernel, alternating the aarch64 command with `./direct.nwasm | /bin/busybox cat`. Only the host entry counts appear after the guest output.

```text
shell=65
hello ppid=65 ns/call=105
hello ppid=65 ns/call=74
hello ppid=65 ns/call=351
hello ppid=65 ns/call=31
hello ppid=65 ns/call=104
hello ppid=65 ns/call=31
hello ppid=65 ns/call=75
hello ppid=65 ns/call=30
hello ppid=65 ns/call=72
hello ppid=65 ns/call=30
direct entries {"loader":0,"binfmt":5}
```

From the same kernel in a separate boot with the nix-wasm BusyBox image admitted (functional test output below). The first `cat` read an empty FIFO, the aarch64 shell observed its sleeping process state, then wrote data and waited for it to exit. A second reader got SIGTERM while sleeping. The last two lines of guest stderr came from the Wasm shell. The outer shell's `wait` and the asserted PID comparison succeeded.

```text
WASM-ECHO
busybox
kwwasi
WASM-SHELL
reader=(busybox) state=S
ARM-to-WASM-to-ARM
SIGTERM wait=143
exec-wasm-to-arm-same-pid
exec-wasm-to-wasm
sh: waitpid: Function not implemented
sh: waitpid: Function not implemented
direct applets {"loader":0,"binfmt":8}
```

From the separate-memory proxy, the same BusyBox applets produced the following guest stdout and stderr. The host also reported ENOSYS for unsupported syscalls.

```text
WASM-ECHO
busybox
kwwasi
WASM-SHELL
sh: getcwd: Function not implemented
sh: waitpid: Function not implemented
```

## What belongs in the native backend

**A. Share the kernel Memory and translate each guest access.** Allocate an ILP32 address space in the task's mm, including stack, TLS, brk, mmap, VDSO/signal trampoline if provided and the exec argument block, all below 4 GiB. Memory64 lowering preserves 64-bit kernel pointers, registers and PTEs. Only the physical Wasm memory/table indexing gets narrowed. Linux user memory is paged in 4 KiB units. Sv48 uses VA bits 39, 30, 21 and 12 to select four 9-bit indices, 8-byte PTEs, PFN in bits 53:10. For wasm32 the first index is always zero and the second is 0–3. The leaf must have V/U, the requested R/W permission and A/D as appropriate. An absent or write-protected leaf must take the Linux fault path. Retry when Linux resolves it, and deliver the appropriate signal when it cannot. kwemu rejects intermediate superpages. `arch/wasm/include/asm/pgtable.h:20,40,58`, `src/emu/kwemu.zig:435`, `arch/wasm/mm/fault.c:31,68,109,219`.

Our retarget forces the existing rewriter's helper path and uses unkernel's **actual current-mm walker**. An inline version or a read/write software TLB is a speed optimization. Cache a page delta keyed by mm/epoch, VPN and permission, invalidate on switch, COW, mprotect, unmap and remote shootdown before pages can be reused. A per-instance root alone does not invalidate cached leaf translations. On SMP read each PTE once, update A/D with the same atomic protocol, and finish using the translation before acknowledging a flush. Writes to pages executable by kwemu also have to invalidate its decoded/JIT code under the same rules as other writable aliases. Cover bulk copy/fill/init, overlapping copies, cross-page unaligned operations, atomics and alignment, TLS and relocations. Translate or reject every new memory opcode, multi-memory, memory.grow/size, SIMD, raw imports, active data and element segments. A guest-private indirect function table is essential. Handing a raw user module the kernel table or allowing an active data segment to initialize kernel physical offsets breaks isolation. `runtime/softmmu-pass.ts:41,92,187,533,2349`, `arch/wasm/mm/fault.c:208`, `.agents/kernel/smp.md:207`.

**Syscall ABI.** The two targets share several asm-generic numbers, including getppid=173 and write=64. A direct binding to the arm64 table for arbitrary numbers is incorrect. Accept the nix-wasm SP/TP/nr/N-argument veneers. Sign/zero extend by argument type, implement ILP32 struct and nested pointer layouts, split 64-bit args and legacy/time64 variants, mmap2 offsets and arch-specific flags. In the fixture, wasm32 clock_gettime64=403 maps to arm64 clock_gettime=113. We found a concrete difference in O_DIRECTORY (wasm32 octal 0200000, arm64 040000). Reuse Linux compat handlers where the layouts really agree. Preserve syscall-entry and exit work, ptrace, seccomp, pending signals, blocking and restart. Limit all address-returning calls to the ILP32 task size. These changes are necessary even with perfect memory translation.

**Fork, exec, signals, preemption.** Linux dup_mm and write-protection supply data COW. kwemu fork can copy the architectural registers (`arch/wasm/kernel/process.c:416`). Native Wasm has hidden live operands, call frames, mutable globals and instance/table state. JSPI can park and resume the original continuation once. It cannot clone it for the child. Reuse the opt-in asyncify seam or lower resumable calls into explicit state; preserve clone-with-function for ordinary spawn. Recreate the child instance with its own table/TLS/globals and COW addresses without reapplying active initializers or parent relocations. Mixed exec must discard the old user continuation permanently. Provide a wasm32 signal ABI including masks, restorer, sigaltstack and SA_RESTART, plus deterministic poll points at loop backedges and calls. Otherwise pure compute never reaches unkernel's slice boundary. Blocked syscalls also need parking and restart. An engine-held native continuation must pin the task to its CPU until a safe point materializes its state; snapshots require restartable state for *every* such task. `docs/process-model.md:15`, `runtime/kernel-worker.ts:2162,2258`, `.agents/kernel/parking.md:3,29`.

**B. Private Memory, Linux syscall proxy.** This is viable for a narrow accelerator with inherited files and pipes. Each Linux task can keep its real credentials/fds/cwd and service the worker. Even getppid then pays a worker-to-owner-to-vsock round trip. A write copies bytes; writev, readv, sendmsg, recvmsg, SCM_RIGHTS, ioctl and pointer-rich device UAPIs require typed traversal and copy-back with length/alias/error handling. mmap shared with an ELF task, file-backed dirty pages, mprotect, process_vm_readv and cross-process futex keys refer to Linux VMAs and physical pages. A private Wasm Memory cannot map those same frames at arbitrary offsets. Mirroring would need synchronization on ordinary loads/stores and on Linux accesses, undoing the simplicity. Fork needs a memory copy and a copyable execution state. A terminated worker can model death, but custom signal handlers and restart do not follow from killing the helper. Our proxy's limited heap, read-only openat, statx, getdents, write/writev and unsupported calls returning ENOSYS are sufficient for specific applets. They do not implement a general Linux personality.

**C. Reuse the JIT host for module lifecycle.** Its compile cache, per-CPU instantiation and teardown are useful precedents. kwemu's compiled exports are internal basic-block functions with live CPU arguments, short budgets and a bounded slot pool. A linked musl executable expects an entry stack, private table/globals, relocations and TLS. Give native modules a separate loader and state in Linux. Cache validated, instrumented code by contents and ABI version and instantiate per task; avoid caching user mutable state across exec. Use binfmt_misc + an ELF starter as a narrow bring-up tool. A real binfmt with a per-mm mode and a second branch in the return-to-user loop eliminates the starter. Distinguish Linux Wasm from WASI before committing exec (e.g. validated ABI metadata from the toolchain plus a compatibility recognizer for existing images). Both share the same eight-byte magic. The fixture uses per-image byte matching as its temporary discriminator. Reject a module returning ENOEXEC before begin_new_exec so the next format can handle it.

## Performance

Apple M1 Pro, macOS arm64, Node 26.13.1, one UP guest at a time, with other builds and other users' work running on the host. The probe executes 4,096 calls per program and checks every returned PPID. Inputs were the production-wrapper PIC command (9.8 KiB) and the static BusyBox from the default MMU/fork initramfs (4.3 MiB). The two guest-clock reads bracket the loop. The Wasm clock adapter uses the guest monotonic clock; timestamp call overhead is amortized over the 4,096 calls. Results include wall-clock scheduling noise and exclude exec/compile/teardown. Each row below contains five per-run means; the median is the middle of those five means.

| Execution path | Measured ns/getppid, run order | Median |
|---|---|---:|
| Source-built unkernel, kwemu aarch64 | 105, 351, 104, 75, 72 | 104 ns |
| Same source build, native wasm32 binfmt | 74, 31, 31, 30, 30 | 31 ns |
| Packaged unkernel, kwemu aarch64 | 158, 347, 80, 193, 208 | 193 ns |
| Same packaged kernel, separate-memory proxy | 535929, 431040, 353460, 124126, 75599 | 353 µs |
| Same packaged kernel, shared Memory inside ELF starter | 307, 86, 65, 166, 69 | 86 ns |
| nix-wasm default MMU kernel, same wasm32 executable | 77, 73, 73, 75, 38 | 73 ns |

In each unkernel boot the runner interleaves paths in table order. The source build has normal syscall entry/exit for native getppid. Its native path does not charge kwemu's scheduling budget, and the loop contains almost no user data accesses. In an earlier build before the mixed-exec addition the two medians were 49 and 82 ns, respectively for native Wasm and aarch64. The ELF starter's inner getppid calls omit syscall entry/exit. On the proxy path each call issues a vsock request serviced by the helper. A separate series under host contention gave a 457 µs proxy median. These costs apply to the tested paths. The exact binary from the repository's clang wrapper was used for all three Wasm paths and for the nix-wasm baseline.

### BusyBox checksum

I timed full guest exec to exit on the same source-built kernel, including the kernel control call, executable loading, VM setup, CRC and output. Both BusyBox builds produced `3018728591 1048576 /tmp/applet/1MiB` on the same 1 MiB tmpfs file of zeros. One warm round per case, then five trials, alternating command and input order. Each value is a median wall time. The zero-byte run used `/dev/null`.

| Guest executable | Empty input | 1 MiB |
|---|---:|---:|
| Base aarch64 BusyBox via kwemu | 1.3 ms | 14.4 ms |
| nix-wasm BusyBox, Wasm-to-Wasm checked walker | 4.2 ms | 53.2 ms |
| nix-wasm BusyBox, earlier JS adapter to the same walker | 4.2 ms | 167.5 ms |

A typed import from the native module into the kernel avoids the JS call and BigInt conversions on each address translation. This cut the 1 MiB median by about 3×. The native applet still took about 3.7× as long as kwemu's on this input. The comparison uses the actual two shipped BusyBox builds, which can differ in configuration and CRC implementation. It does not isolate ISA or MMU cost. `WASM32_SPIKE_JS_WALK=1` selects the slower adapter for reproduction. The next performance experiment is an inline, permission-checked per-page fast path measured on this same checksum, alongside an actual Yore workload.

`walk.c` separately tests serialized pointer chasing through checked, present mappings, with a low-32-bit VA and the same physical payload on each path. Medians of seven interleaved **thread CPU** timings after three warm rounds, 1,048,576 loads per round, ns/load:

| Working set | nix-style 2-level | Sv48 4-level | Sv48 + 64-entry direct-mapped read TLB |
|---|---:|---:|---:|
| 16 pages | 6.74 | 11.11 | 5.83 |
| 1,024 pages | 15.67 | 19.35 | 18.61 |

Four dependent reads cost more than two in this test. A 16-page working set repeatedly hits the TLB. The larger permutation thrashes it. These figures exclude invalidation, page faults, SMP and real application mix. nix-wasm's separate real-compiler benchmarks report 3.01–4.10× vs untranslated on memory-heavy loops and ~1.01× on compute-mixed code (`spikes/softmmu/REAL-BINARY.md`). A Yore workload still needs measurement.

## Reproduce the runs

Run from this nix-wasm checkout. The shell below is Bash. Use Linux with clang/LLVM 21+, CMake, Ninja, GCC, GNU Make, flex, bison, bc, cpio, Nix, Node 26 with JSPI, Zig 0.16.0 and the repository's normal JS dependencies. The optional `build-probes.sh` is the earlier freestanding bring-up fixture. All figures here use the normal command built below. Use a scratch filesystem with room for the LLVM and Linux sources. The two patch files have **different roots**. The npm release supplies the same aarch64 base filesystem to both unkernel builds.

```bash
D="$(pwd -P)/spikes/wasm32-on-unkernel"
T="$(mktemp -d)"
T="$(cd "$T" && pwd -P)"
S="$T/unkernel"
B="$T/programs"
L="$S/vendor/src/linux-wasm-kernel"
KOUT="$T/kout"
mkdir -p "$B" "$T/npm" "$T/baseline" "$T/applets"
git clone https://github.com/pithings/unkernel.git "$S"
git -C "$S" checkout --detach 3729b2e6e7dd06477c73a4976c521ef72c12524f
git -C "$S" apply "$D/unkernel-proxy.patch"

npm pack unkernel@0.2.0-261128-df6d726 --pack-destination "$T/npm"
tar -xzf "$T"/npm/*.tgz -C "$T/npm"
PACK="$T/npm/package/dist/unkernel.wasm"
npm install --prefix "$T/tools" binaryen@132.0.0
BINJS="$T/tools/node_modules/binaryen/index.js"
node --input-type=module - "$PACK" "$T/base.cpio" <<'JS'
import fs from 'node:fs';
const [input, output] = process.argv.slice(2);
const m = new WebAssembly.Module(fs.readFileSync(input));
fs.writeFileSync(output, Buffer.from(WebAssembly.Module.customSections(m, 'unkernel.initrd')[0]));
JS

mkdir -p "$L"
git -C "$L" init -q
git -C "$L" fetch --depth 1 https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git 7595a62d45ee1a2297eafa5f2ef5d0a45142d84d
git -C "$L" checkout -q -b kw-arm64-user FETCH_HEAD
while read -r patch; do
  git -C "$L" -c user.name=Spike -c user.email=spike@localhost am "$S/kernel/patches/linux/$patch"
done < "$S/kernel/patches/linux/series"
git -C "$L" apply "$D/native-entry.patch"
(cd "$S" && kernel/build.sh toolchain && kernel/build.sh binaryen && zig build -j3 -Dkwemu-jit=true)
(cd "$S" && KWEMU="$S/zig-out/lib/libkwemu.a" KOUT="$KOUT" JOBS=6 kernel/build.sh kernel)
node "$S/kernel/tools/bundle.mjs" "$KOUT/vmlinux32.wasm" "$T/base.cpio" \
  --cmdline 'console=hvc0 rdinit=/init' -o "$T/source.wasm"
```

I compiled the kernel in an aarch64 NixOS OrbStack VM and ran the guests on macOS. The upstream full LLVM build in this environment failed to start `llvm-min-tblgen` because its C++ runtime was missing. I built the patched `lldWasm` and `lldCommon` targets against Nix's LLVM 22.1.8 instead, linked a small `lldMain` driver selecting the Wasm backend, and launched it with that LLVM closure's glibc loader. The resulting `wasm-ld --version` was `LLD 22.1.8`. I pointed the fake-LLVM directory at unwrapped clang 21.1.7, kept the build output on the VM's Linux filesystem, built kwemu with Zig 0.16.0, and used the following build steps. The same Linux configuration, linker patches and lowering are selected by the upstream commands above. The macOS-mounted source checkout has case collisions in unrelated netfilter and memory-model filenames. The affected netfilter targets were disabled in the tested configuration.

```bash
make_args=(-C "$L" O="$KOUT" ARCH=wasm LLVM="$S/kernel/tools/fake-llvm/"
  REAL_LLVM="$S/vendor/toolchain/bin/" CROSS_COMPILE=wasm64-unknown-unknown-
  HOSTCC=gcc KWEMU="$S/zig-out/lib/libkwemu.a")
make "${make_args[@]}" kw_defconfig
make "${make_args[@]}" -j6 vmlinux
BINARYEN_CORES=4 "$S/vendor/toolchain/binaryen/bin/wasm-opt" "$KOUT/vmlinux" \
  -g --memory64-lowering --table64-lowering -O2 -o "$KOUT/vmlinux32.wasm"
```

Build the normal command and extract the same BusyBox used by nix-wasm. The compiler was built on the VM. The cached x86_64-linux flake outputs below supply architecture-independent guest bytes. The wasm32 command SHA-256 was `6a616c0e7cd1ee1cda6064a31e0d5b8fcf3166b6ede1f2f30af3d170bc18f021`. BusyBox was `b527c0fef7a14b83f4d0bd6808ace8c803d0c199b2bcaa032bff4ed93c6dc15b`.

```bash
HOST="$(nix eval --raw --impure --expr builtins.currentSystem)"
CCDIR="$(nix build --no-link --print-out-paths ".#legacyPackages.$HOST.stdenv.cc")"
cache=(--option extra-substituters https://nix-wasm.cachix.org
  --option extra-trusted-public-keys nix-wasm.cachix.org-1:UlXbCihIfmQnzcyTQuRutvD0IPVVoHHAoIamxBJZUb0=)
IR="$(nix build --no-link --print-out-paths "${cache[@]}" .#packages.x86_64-linux.wasm-initramfs)"
NK="$(nix build --no-link --print-out-paths "${cache[@]}" .#packages.x86_64-linux.kernel)"
"$CCDIR/bin/wasm32-unknown-linux-musl-cc" -O2 -DPROBE_CRT -mexec-model=command \
  "$D/loop.c" -o "$B/direct.nwasm"
cp "$B/direct.nwasm" "$B/loop.wasm"
zig cc -target aarch64-linux-musl -mcpu=generic -O2 -s -static "$D/loop.c" -o "$B/loop.a64"
zig cc -target aarch64-linux-musl -mcpu=generic -O2 -s -static "$D/loader.c" -o "$B/loader"
zig cc -target aarch64-linux-musl -mcpu=generic -O2 -s -static "$S/guest/src/kwwasi.c" -o "$B/kwwasi"
(gzip -dc "$IR/initramfs.cpio.gz" | (cd "$T/applets" && cpio -id bin/busybox))
cp "$T/applets/bin/busybox" "$T/applets/busybox"
cp "$B/kwwasi" "$T/applets/"
node "$D/prepare-direct.mjs" "$BINJS" "$PACK" "$B/direct.nwasm" "$T/starter.wasm" "$T/loop-native.wasm"
node "$D/prepare-direct.mjs" "$BINJS" - "$T/applets/busybox" - "$T/busybox-native.wasm"
```

Run each command to completion before starting the next guest. The runner mounts original inputs read-only and copies them into the disposable guest. The stock SDK logs an unresolved-import warning while building its base import object. The spike then installs both imports before instantiation. The entry-count assertions would fail if the native calls did not run.

```bash
node "$D/run.mjs" "$S" "$T/source.wasm" "$B" "$T/loop-native.wasm" binfmt
node "$D/applets.mjs" "$S" "$T/source.wasm" "$T/applets" "$T/busybox-native.wasm" checksum
node "$D/run.mjs" "$S" "$T/starter.wasm" "$B" "$T/loop-native.wasm"
node "$D/applets.mjs" "$S" "$PACK" "$T/applets"

cp "$IR/initramfs.cpio.gz" "$T/baseline/initramfs.cpio.gz"
chmod u+w "$T/baseline/initramfs.cpio.gz"
ln -s "$NK/vmlinux.wasm" "$T/baseline/vmlinux.wasm"
cp "$B/direct.nwasm" "$T/baseline/probe"
(cd "$T/baseline" && echo probe | cpio -o -H newc | gzip >> initramfs.cpio.gz)
LINUX_WASM_ARTIFACTS="file://$T/baseline/" node "$D/baseline.mjs"

clang --target=wasm32 -O3 -nostdlib \
  -Wl,--no-entry,--export=walk2,--export=walk4,--export=tlb4,--initial-memory=8388608 \
  "$D/walk.c" -o "$T/walk.wasm"
node "$D/walk.mjs" "$T/walk.wasm"
```

## Estimated engineering cost and decision gate

Estimates are person-weeks for an engineer familiar with these two ports, cumulative where indicated, with real cross-ISA tests. A narrow proxy for selected command-line accelerators is about 1–3 weeks to harden; general mmap/futex/fork fidelity makes it an unsuitable migration route. For the shared backend, budget 2–4 weeks to turn the fixed-image proof into a metadata-sized static loader, with a tested ILP32 syscall subset, fault behavior and mixed pipes on UP. Budget 6–10 weeks cumulative for representative libc calls, mixed exec/spawn, real BusyBox workloads and signal handling. Budget 12–24+ weeks cumulative for opt-in real fork, SMP shootdowns, preemption, parking/snapshot, debugger semantics, validation and workload/performance coverage. Driver ioctl coverage and application-specific compatibility can extend this. The aarch64 path can run existing ELF files, but availability in a Nix cache alone does not establish that every package's ISA, kernel configuration, driver or service requirements are met.

**Smallest next step.** Keep the sleeping-FIFO test and install a real wasm32 SIGUSR1 handler on that reader. Run it twice, with and without SA_RESTART, and assert the handler ran, read returned EINTR or resumed as requested, the file offset/data stayed correct, and the aarch64 parent reaped the expected status. That tests the missing signal-frame and restart boundary using a task we already know can sleep. Then fork an asyncified wasm32 parent, change one page in the child, return twice, and verify isolated data and waits. Compare a representative native Yore command and its prebuilt aarch64 counterpart before committing to migration.

## Licensing

Unkernel's project default is GPL-2.0-or-later, with file-level exceptions. Upstream labels its Linux patch series and fake-LLVM tools GPL-2.0-only, the JS SDK and web page MIT, and the LLVM patches Apache-2.0 WITH LLVM-exception. The distributed npm package declares MIT AND GPL-2.0-only and includes a Linux kernel and BusyBox. Guest packages retain their own licenses. The combined project's default is insufficient as a license label for a shipped kernel binary. No upstream binaries are committed in this spike. [Upstream licensing statement](https://github.com/pithings/unkernel/blob/3729b2e6e7dd06477c73a4976c521ef72c12524f/README.md#L876) · [Third-party notices](https://github.com/pithings/unkernel/blob/3729b2e6e7dd06477c73a4976c521ef72c12524f/THIRD-PARTY.md)
