import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [src, kernel, bin, direct, bench] = process.argv.slice(2);
const { createKernel, serveWasiPrograms, nodeFs } = await import(
  pathToFileURL(path.resolve(src, "js/node.ts"))
);
let runs;
if (direct) {
  const { installDirect } = await import("./direct.mjs");
  runs = await installDirect(src, path.join(bin, "busybox"), direct);
}
const vm = await createKernel({
  kernel,
  mounts: { "/mnt/test": { fs: nodeFs(path.resolve(bin)), readOnly: true } },
});
const service = serveWasiPrograms(vm.vsock, { log: console.error });
try {
  const result = await vm.exec(
    "sh",
    [
      "-c",
      String.raw`set -e
mkdir -p /tmp/applet
cd /tmp/applet
cp /mnt/test/busybox /mnt/test/kwwasi .
chmod 755 busybox kwwasi
test -e /proc/sys/fs/binfmt_misc/wasi
${direct ? "" : "cp kwwasi /usr/lib/kw/kwwasi"}
./busybox echo WASM-ECHO
./busybox ls
./busybox sh -c 'echo WASM-SHELL'
${
  direct
    ? `mkfifo input
./busybox cat <input >reply &
reader=$!
exec 3>input
sleep 0.25
read pid comm state rest </proc/$reader/stat
echo "reader=$comm state=$state"
test "$comm" = "(busybox)"
test "$state" = S
echo ARM-to-WASM-to-ARM >&3
exec 3>&-
wait "$reader"
/bin/busybox cat reply
./busybox cat <input >/dev/null &
reader=$!
exec 3>input
sleep 0.25
read pid comm state rest </proc/$reader/stat
test "$comm" = "(busybox)"
test "$state" = S
kill -TERM "$reader"
rc=0
wait "$reader" || rc=$?
exec 3>&-
echo "SIGTERM wait=$rc"
test "$rc" = 143
./busybox sh -c 'export BEFORE=$$; exec /bin/sh -c "$1"' doexec 'test "$$" = "$BEFORE" && echo exec-wasm-to-arm-same-pid'
./busybox sh -c 'exec ./busybox echo exec-wasm-to-wasm'`
    : ""
}
`,
    ],
    { user: "root" },
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  assert.equal(result.exitCode, 0);
  if (direct) {
    assert.deepEqual(runs, { loader: 0, binfmt: 8 });
    console.log("direct applets", JSON.stringify(runs));
  }
  assert.equal(
    result.stdout,
    "WASM-ECHO\nbusybox\nkwwasi\nWASM-SHELL\n" +
      (direct
        ? "reader=(busybox) state=S\nARM-to-WASM-to-ARM\nSIGTERM wait=143\nexec-wasm-to-arm-same-pid\nexec-wasm-to-wasm\n"
        : ""),
  );
  if (direct && bench === "checksum") {
    const payload = "/tmp/applet/1MiB";
    const root = { user: "root" };
    const setup = await vm.exec(
      "/bin/busybox",
      ["dd", "if=/dev/zero", "of=" + payload, "bs=65536", "count=16"],
      root,
    );
    assert.equal(setup.exitCode, 0);
    const commands = ["/bin/busybox", "/tmp/applet/busybox"];
    const cases = [
      ["/dev/null", "4294967295 0"],
      [payload, "3018728591 1048576"],
    ];
    for (let round = 0; round < 6; round++) {
      for (const [input, checksum] of cases) {
        for (const cmd of commands) {
          const start = process.hrtime.bigint();
          const r = await vm.exec(cmd, ["cksum", input], root);
          const ms = Number(process.hrtime.bigint() - start) / 1e6;
          assert.equal(r.exitCode, 0, r.stderr);
          assert.equal(r.stdout.trim(), checksum + " " + input);
          if (round) console.log("cksum", input, cmd, ms.toFixed(1), "ms");
        }
      }
      commands.reverse();
      cases.reverse();
    }
    assert.deepEqual(runs, { loader: 0, binfmt: 20 });
  }
} finally {
  service.close();
  await vm.stop();
}
