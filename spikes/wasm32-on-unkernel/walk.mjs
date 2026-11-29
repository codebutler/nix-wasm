import fs from "node:fs";
import assert from "node:assert/strict";
const {
  instance: { exports: e },
} = await WebAssembly.instantiate(fs.readFileSync(process.argv[2]));
const dv = new DataView(e.memory.buffer);
const vaBase = 0x40000000,
  physBase = 0x100000;
function setPte(at, phys, flags) {
  dv.setBigUint64(at, BigInt((phys >>> 12) * 1024 + flags), true);
}
dv.setUint32(0x10000 + 4 * (vaBase >>> 22), 0x11000, true);
setPte(0x20000, 0x21000, 1);
setPte(0x21000 + 8, 0x22000, 1);
for (let i = 0; i < 1024; i++) {
  const phys = physBase + i * 4096;
  const leaf = 0x23000 + (i >> 9) * 4096;
  setPte(0x22000 + 8 * (i >> 9), leaf, 1);
  setPte(leaf + 8 * (i & 511), phys, 0x53);
  dv.setUint32(0x11000 + 4 * i, phys + 1, true);
}
for (const pages of [16, 1024]) {
  // One full-period permutation, dependent address loads, same pages on every path.
  for (let i = 0; i < pages; i++)
    dv.setUint32(
      physBase + 4096 * i,
      vaBase + 4096 * ((i * 5 + 1) % pages),
      true,
    );
  const names = ["walk2", "walk4", "tlb4"],
    n = 1 << 20;
  const samples = Object.fromEntries(names.map((name) => [name, []]));
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < names.length; i++) {
      const name = names[(i + round) % names.length];
      const start = process.threadCpuUsage();
      assert.equal(e[name](vaBase, n), vaBase);
      const cpu = process.threadCpuUsage(start);
      if (round >= 3) samples[name].push((1000 * (cpu.user + cpu.system)) / n);
    }
  }
  for (const name of names)
    console.log(
      pages,
      name,
      samples[name].sort((a, b) => a - b)[3].toFixed(2),
      "CPU ns/load",
    );
}
