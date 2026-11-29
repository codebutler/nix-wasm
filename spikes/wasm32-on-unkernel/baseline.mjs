import assert from "node:assert/strict";
import { bootNode } from "../../runtime/demo/node/boot-node.mjs";
const vm = await bootNode({ nix: false });
try {
  assert.ok(await vm.waitForPrompt(90000));
  vm.send(
    "export WASM_PROBE=present; for i in 1 2 3 4 5; do /probe; done; echo BENCH-$((6*7))\n",
  );
  assert.ok(await vm.waitForOutput(/BENCH-42/, 90000));
  const rows = vm.snapshot().match(/hello ppid=\d+ ns\/call=\d+/g) ?? [];
  console.log(rows.join("\n"));
  assert.equal(rows.length, 5);
} catch (e) {
  console.error(vm.snapshot().slice(-3000));
  throw e;
} finally {
  vm.kill();
}
