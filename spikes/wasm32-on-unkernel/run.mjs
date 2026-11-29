import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

const [src, kernel, binaries, direct, kind] = process.argv.slice(2);
const { createKernel, serveWasiPrograms, nodeFs } = await import(
  pathToFileURL(path.resolve(src, "js/node.ts"))
);
let runs;
if (direct) {
  const { installDirect } = await import("./direct.mjs");
  runs = await installDirect(src, path.join(binaries, "direct.nwasm"), direct);
}
const vm = await createKernel({
  kernel,
  mounts: {
    "/mnt/test": { fs: nodeFs(path.resolve(binaries)), readOnly: true },
  },
});
const service = serveWasiPrograms(vm.vsock);
try {
  const script = `set -e
mkdir -p /tmp/spike
cp /mnt/test/* /tmp/spike/
cd /tmp/spike
chmod 755 *
d=/proc/sys/fs/binfmt_misc
mount -t binfmt_misc none "$d" 2>/dev/null || true
echo ':linuxprobe:E::wasm::/tmp/spike/kwwasi:P' > "$d/register"
${direct && kind !== "binfmt" ? 'echo ":direct:E::nwasm::/tmp/spike/loader:" > "$d/register"' : ""}
export WASM_PROBE=present
echo "shell=$$"
for i in 1 2 3 4 5; do
  ./loop.a64
  ${kind === "binfmt" ? "" : "./loop.wasm | /bin/busybox cat"}
  ${direct ? "./direct.nwasm | /bin/busybox cat" : ""}
done
`;
  const r = await vm.exec("sh", ["-c", script], { user: "root" });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  assert.equal(r.exitCode, 0);
  const lines = r.stdout.trim().split("\n");
  const pid = Number(/^shell=(\d+)$/.exec(lines.shift())?.[1]);
  assert.ok(pid > 0);
  assert.equal(lines.length, direct && kind !== "binfmt" ? 15 : 10);
  if (direct) {
    assert.deepEqual(
      runs,
      kind === "binfmt" ? { loader: 0, binfmt: 5 } : { loader: 5, binfmt: 0 },
    );
    console.log("direct entries", JSON.stringify(runs));
  }
  for (const line of lines)
    assert.match(
      line,
      new RegExp("^hello ppid=" + pid + " ns/call=[1-9][0-9]*$"),
    );
} finally {
  service.close();
  await vm.stop();
}
