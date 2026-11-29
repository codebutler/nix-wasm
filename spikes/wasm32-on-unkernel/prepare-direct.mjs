// Post-link equivalent of adding a private arch syscall to the UP research kernel.
// Use the name section and exports, never hard-coded code/table addresses.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { instrument } from "../../runtime/softmmu-pass.ts";
const [binaryen, kernel, probe, outKernel, outProbe] = process.argv.slice(2);
const { default: B } = await import(pathToFileURL(binaryen));
if (kernel !== "-") {
  const k = B.readBinary(fs.readFileSync(kernel));
  const handler = k.getFunction(
    B.getExportInfo(k.getExport("__wasm_sys_ni_syscall")).value,
  );
  const regs = () => k.local.get(0, B.i64);
  k.addFunctionImport("native_probe", "unkernel", "native_probe", B.i64, B.i64);
  const nr = k.i64.load(8 * 8, 8, k.i32.wrap(regs()));
  B._BinaryenFunctionSetBody(
    handler,
    k.if(
      k.i64.eq(nr, k.i64.const(244)),
      k.call("native_probe", [regs()], B.i64),
      B.getFunctionInfo(handler).body,
    ),
  );
  fs.writeFileSync(outKernel, k.emitBinary());
  k.dispose();
}

// The existing rewriter handles cross-page and bulk operations. Force its
// out-of-line checked path, then replace its walker with unkernel's uaccess.
const bytes = instrument(fs.readFileSync(probe), {
  checked: true,
  exportControls: true,
  inlineLimit: 0,
  faultTableIndex: 0,
});
const u = B.readBinary(bytes);
const ck = u.getFunction(
  B.getExportInfo(u.getExport("__mmu_translate_ck")).value,
);
u.addFunctionImport(
  "user_phys",
  "spike",
  "user_phys",
  B.createType([B.i32, B.i32]),
  B.i32,
);
B._BinaryenFunctionSetBody(
  ck,
  u.call("user_phys", [u.local.get(0, B.i32), u.local.get(1, B.i32)], B.i32),
);
// UP uses an unshared Memory. Adapt the single memory import; all guest
// accesses (including atomics in the crt) still go through the rewriter.
// The standard dylink command has passive data and a deferred init function.
const compiled = Buffer.from(u.emitBinary());
const pic = WebAssembly.Module.imports(
  new WebAssembly.Module(fs.readFileSync(probe)),
).some((i) => i.name === "__memory_base");
for (let i = 0; i < u.getNumDataSegments(); i++) {
  if (u.getDataSegmentInfo(u.getDataSegmentByIndex(i)).passive !== pic)
    throw Error("unexpected segment mode");
}
const parts = [compiled.subarray(0, 8)];
let at = 8;
function leb() {
  let n = 0,
    shift = 0,
    b;
  do {
    b = compiled[at++];
    n += (b & 127) * 2 ** shift;
    shift += 7;
  } while (b & 128);
  return n;
}
function limits(memory) {
  const position = at,
    flags = leb();
  if (flags > 3) throw Error("unsupported import limits");
  if (memory) compiled[position] = flags & ~2;
  leb();
  if (flags & 1) leb();
}
while (at < compiled.length) {
  const start = at,
    id = compiled[at++],
    size = leb(),
    end = at + size;
  if (id === 2 && pic) {
    for (let n = leb(); n; n--) {
      const mod = leb();
      at += mod;
      const name = leb();
      at += name;
      switch (compiled[at++]) {
        case 0:
          leb();
          break;
        case 1:
          at++;
          limits(false);
          break;
        case 2:
          limits(true);
          break;
        case 3:
          at += 2;
          break;
        default:
          throw Error("unsupported import");
      }
    }
    if (at !== end) throw Error("import parse");
  }
  at = end;
  if (pic || (id !== 11 && id !== 12))
    parts.push(compiled.subarray(start, end));
}
fs.writeFileSync(outProbe, Buffer.concat(parts));
