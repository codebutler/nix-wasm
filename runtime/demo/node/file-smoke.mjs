// file-smoke.mjs — boots (nix:true) and identifies files in-guest with
// file(1). Proves the binary runs AND that libmagic finds its compiled
// database (share/misc/magic.mgc, read from file's own store path): without
// the database every answer is "data", so the checks name real types — an
// shell script, a gzip stream and a directory. Exit 0 pass / 1 fail /
// 2 inconclusive (boot panic; re-run).
import { bootNode } from "./boot-node.mjs";

const s = await bootNode({ nix: true });
let pass = false;
try {
  let reached;
  try {
    reached = await s.waitForPrompt(180000);
  } catch (e) {
    if (e.message === "KERNEL_PANIC") {
      console.log("[file-smoke] INCONCLUSIVE — kernel panic on boot; re-run");
      s.kill();
      process.exit(2);
    }
    throw e;
  }
  if (!reached) throw new Error("no prompt");
  s.send(
    "printf '#!/bin/sh\\necho hi\\n' > /tmp/t.sh && " +
      "echo hello | gzip > /tmp/t.gz && " +
      "file /tmp/t.sh /tmp/t.gz /tmp | tee /tmp/file.out && " +
      "grep -q 't.sh: POSIX shell script' /tmp/file.out && " +
      "grep -q 't.gz: gzip compressed data' /tmp/file.out && " +
      "grep -qE '^/tmp: +directory' /tmp/file.out && " +
      // The database again from tmpfs, which the kernel can map: libmagic
      // then mmaps it and mprotects it, as it does from the installed ext4
      // image. The NOMMU kernel has no mprotect.
      'cp "$(dirname "$(readlink -f "$(command -v file)")")/../share/misc/magic.mgc" /tmp/m.mgc && ' +
      "file -m /tmp/m.mgc /tmp/t.sh | grep -q 'POSIX shell script' && echo FILE_SMOKE_OK\n",
  );
  pass = await s.waitForOutput(/FILE_SMOKE_OK/, 180000);
} finally {
  console.log("\n── transcript tail ──\n" + s.snapshot().slice(-2000));
  s.kill();
}
console.log("\n[file-smoke] " + (pass ? "PASS" : "FAIL"));
process.exit(pass ? 0 : 1);
