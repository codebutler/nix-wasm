// UP-only test capability. The only shared-memory code admitted is a trusted,
// ahead-of-time transformed fixture. Never instantiate guest-provided bytes
// against the kernel memory or its function table.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

export async function installDirect(src, original, instrumented) {
  const { Kernel } = await import(
    pathToFileURL(path.resolve(src, "js/core/kernel.ts"))
  );
  const expected = fs.readFileSync(original);
  const raw = new WebAssembly.Module(expected);
  const transformed = new WebAssembly.Module(fs.readFileSync(instrumented));
  const pic = WebAssembly.Module.imports(raw).some(
    (i) => i.name === "__memory_base",
  );
  let init;
  if (!pic) {
    const privateMemory = new WebAssembly.Memory({ initial: 5 });
    const originalEnv = { memory: privateMemory };
    for (const imp of WebAssembly.Module.imports(raw))
      if (imp.kind === "function")
        originalEnv[imp.name] = () => {
          throw Error("unexpected start");
        };
    new WebAssembly.Instance(raw, { env: originalEnv });
    init = new Uint8Array(privateMemory.buffer);
  }
  const runs = { loader: 0, binfmt: 0 };
  const standardImports = Kernel.prototype.imports;
  Kernel.prototype.imports = function () {
    const imports = standardImports.call(this);
    imports.unkernel.native_accept = (p, total, off, n) =>
      Number(total) === expected.length &&
      expected
        .subarray(Number(off), Number(off) + n)
        .equals(new Uint8Array(this.memory.buffer, Number(p), n))
        ? 1
        : 0;
    const run = (regs, native) => {
      const k = this.exports;
      const memory = this.memory;
      const dv = new DataView(memory.buffer);
      function phys(va, write) {
        const p = k.kw_user_addr(va, 1n, Number(write));
        if (!p) throw Error("unmapped user address " + va.toString(16));
        return Number(p);
      }
      const bytes = new Uint8Array(memory.buffer);
      if (!native) {
        const image = dv.getBigUint64(Number(regs), true);
        const length = dv.getBigUint64(Number(regs) + 8, true);
        if (length !== BigInt(expected.length)) return -8n;
        for (let i = 0; i < expected.length; ) {
          const va = image + BigInt(i),
            p = phys(va, false),
            n = Math.min(4096 - Number(va % 4096n), expected.length - i);
          if (!expected.subarray(i, i + n).equals(bytes.subarray(p, p + n)))
            return -8n;
          i += n;
        }
      }
      for (let va = 0x10000; !pic && va < init.length; va += 4096)
        bytes.set(init.subarray(va, va + 4096), phys(BigInt(va), true));
      const end = {};
      let rc = 126;
      const userPhys = (va, kind) => phys(BigInt(va >>> 0), kind !== 0);
      const env = {
        memory,
        __wasm_syscall_0: (sp, tp, nr) =>
          nr === 173 ? Number(k.__wasm_sys_getppid(regs)) : -38,
        __wasm_syscall_1: (sp, tp, nr, status) => {
          if (nr !== 94 && nr !== 93) return -38;
          rc = status;
          throw end;
        },
        __wasm_syscall_2: (sp, tp, nr, clock, va) => {
          if (nr !== 403 || clock !== 1) return -38;
          const ns = k.ktime_get();
          // Fixture timespec is aligned. Translate both fields individually.
          dv.setBigInt64(userPhys(va, 1), ns / 1000000000n, true);
          dv.setBigInt64(userPhys(va + 8, 1), ns % 1000000000n, true);
          return 0;
        },
        __wasm_syscall_3: (sp, tp, nr, fd, va, len) =>
          nr === 64
            ? Number(k.ksys_write(fd, BigInt(va >>> 0), BigInt(len >>> 0)))
            : -38,
      };
      if (pic)
        Object.assign(env, {
          __stack_pointer: new WebAssembly.Global(
            { value: "i32", mutable: true },
            native ? 0x800000 : 0x30000,
          ),
          __memory_base: 0x10000,
          __table_base: 1,
          __indirect_function_table: new WebAssembly.Table({
            element: "anyfunc",
            initial: 4096,
          }),
          capture_stack: () => {
            throw Error("fork outside the probe ABI");
          },
          __wasm_abort: () => {
            throw Error("musl abort");
          },
          __wasm_syscall_4: () => -38,
          __wasm_syscall_5: () => -38,
          __wasm_syscall_6: () => -38,
        });
      if (native) {
        env.__wasm_syscall_0 = k.probe_syscall0;
        // A promising bridge permits a blocking kernel call to switch tasks.
        // The no-pointer getppid hot path above calls the kernel export directly.
        const generic = WebAssembly.promising(k.probe_generic);
        const dispatch = new WebAssembly.Suspending(
          async (_sp, _tp, nr, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) => {
            if (nr === 93 || nr === 94) {
              rc = a;
              throw end;
            }
            const value = await generic(nr, a, b, c, d, e, f);
            if (nr === 221 && value === 0) throw end;
            return value;
          },
        );
        for (let i = 1; i <= 6; i++) env["__wasm_syscall_" + i] = dispatch;
      }
      runs[native ? "binfmt" : "loader"]++;
      const ex = new WebAssembly.Instance(transformed, {
        env,
        spike: {
          user_phys:
            native && !process.env.WASM32_SPIKE_JS_WALK
              ? k.probe_user_phys
              : userPhys,
        },
      }).exports;
      const stages = [
        ex.__mmu_start,
        ex.__wasm_apply_data_relocs,
        ex.__wasm_early_tp_init,
        ex.__wasm_call_ctors,
        ex._start,
      ].filter(Boolean);
      if (native)
        return (async () => {
          try {
            for (const stage of stages) await WebAssembly.promising(stage)();
          } catch (e) {
            if (e !== end) throw e;
          }
          return rc;
        })();
      try {
        for (const stage of stages) stage();
      } catch (e) {
        if (e !== end) throw e;
      }
      return BigInt(rc);
    };
    imports.unkernel.native_probe = (regs) => run(regs, false);
    imports.unkernel.native_start = new WebAssembly.Suspending(() =>
      run(0n, true),
    );
    return imports;
  };
  return runs;
}
