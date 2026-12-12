// @ts-nocheck
// Tests for runtime/ninep/port-server.ts — direct MessagePort 9P2000.L adapter
// matching pc's sdk/platform/ninep-port-protocol.ts (codebutler/pc#2562).
import { describe, test, expect } from "bun:test";
import { createNinePPortServer } from "./port-server.ts";
import { createNinePServer } from "./server.ts";
import { MemVfs } from "./mem-vfs.ts";
import { encode, decode, P9, NOFID, DOTL_VERSION } from "./protocol.ts";

function attachMockPeer(peerPort, server, meta = {}) {
  const info = {
    cid: meta.cid ?? 1,
    msize: meta.msize ?? 512000,
    mountTag: meta.mountTag ?? "linuxroot",
    aname: meta.aname ?? "/",
    cacheMode: meta.cacheMode ?? "none",
    readOnly: meta.readOnly ?? false,
  };
  const invalidated = [];
  let closed = false;

  peerPort.onmessage = async (ev) => {
    const req = ev.data;
    try {
      if (req.op === "frame") {
        const reply = await server.handle(new Uint8Array(req.data), info.cid);
        const copy = new Uint8Array(reply.byteLength);
        copy.set(reply);
        peerPort.postMessage({ id: req.id, op: "frame", ok: true, data: copy.buffer }, [
          copy.buffer,
        ]);
        return;
      }
      if (req.op === "info") {
        peerPort.postMessage({ id: req.id, op: "info", ok: true, ...info });
        return;
      }
      if (req.op === "invalidate") {
        invalidated.push(req.path ?? "*");
        peerPort.postMessage({ id: req.id, op: "invalidate", ok: true });
        return;
      }
      if (req.op === "close") {
        closed = true;
        peerPort.postMessage({ id: req.id, op: "close", ok: true });
        peerPort.onmessage = null;
        peerPort.close();
      }
    } catch (err) {
      peerPort.postMessage({ id: req.id, ok: false, error: String(err) });
    }
  };
  peerPort.start?.();
  return { invalidated, isClosed: () => closed };
}

describe("createNinePPortServer", () => {
  test("round-trips 9P2000.L frames, info(), invalidate(), and close() over MessageChannel", async () => {
    const vfs = MemVfs.from({ etc: { hostname: "yorenix\n" } });
    const inner = createNinePServer({ vfs, msize: 512000 });
    const ch = new MessageChannel();
    const peer = attachMockPeer(ch.port2, inner, {
      cid: 3,
      mountTag: "linuxroot",
      aname: "/",
      cacheMode: "none",
      readOnly: false,
    });
    const portSrv = createNinePPortServer(ch.port1);

    const info = await portSrv.info();
    expect(info).toEqual({
      cid: 3,
      msize: 512000,
      mountTag: "linuxroot",
      aname: "/",
      cacheMode: "none",
      readOnly: false,
    });
    expect(portSrv.msize).toBe(512000);

    // Tversion -> Rversion
    const verReply = decode(
      await portSrv.handle(
        encode({ type: P9.Tversion, tag: 0xffff, msize: 512000, version: DOTL_VERSION }),
      ),
    );
    expect(verReply.type).toBe(P9.Rversion);
    expect(verReply.version).toBe(DOTL_VERSION);

    // Tattach + Twalk + Tlopen + Tread
    const att = decode(
      await portSrv.handle(
        encode({
          type: P9.Tattach,
          tag: 1,
          fid: 0,
          afid: NOFID,
          uname: "root",
          aname: "/",
          n_uname: 0,
        }),
      ),
    );
    expect(att.type).toBe(P9.Rattach);

    const w = decode(
      await portSrv.handle(
        encode({ type: P9.Twalk, tag: 2, fid: 0, newfid: 1, wnames: ["etc", "hostname"] }),
      ),
    );
    expect(w.type).toBe(P9.Rwalk);
    expect(w.qids.length).toBe(2);

    const open = decode(
      await portSrv.handle(encode({ type: P9.Tlopen, tag: 3, fid: 1, flags: 0 })),
    );
    expect(open.type).toBe(P9.Rlopen);

    const rd = decode(
      await portSrv.handle(encode({ type: P9.Tread, tag: 4, fid: 1, offset: 0, count: 64 })),
    );
    expect(rd.type).toBe(P9.Rread);
    expect(new TextDecoder().decode(rd.data)).toBe("yorenix\n");

    await portSrv.invalidate("/etc/hostname");
    expect(peer.invalidated).toEqual(["/etc/hostname"]);

    await portSrv.close();
    expect(peer.isClosed()).toBe(true);
    expect(portSrv.stats().conns).toBe(0);
    let closedErr;
    try {
      await portSrv.info();
    } catch (e) {
      closedErr = e;
    }
    expect(closedErr?.message).toMatch(/closed/);
  });

  test("handles concurrent in-flight frame requests and surfaces peer errors", async () => {
    const ch = new MessageChannel();
    ch.port2.onmessage = (ev) => {
      const req = ev.data;
      if (req.op === "frame") {
        const bytes = new Uint8Array(req.data);
        if (bytes[0] === 0xff) {
          ch.port2.postMessage({ id: req.id, ok: false, error: "simulated peer failure" });
          return;
        }
        const out = new Uint8Array([bytes[0] ^ 0x55]);
        ch.port2.postMessage({ id: req.id, op: "frame", ok: true, data: out.buffer }, [out.buffer]);
      } else if (req.op === "close") {
        ch.port2.postMessage({ id: req.id, op: "close", ok: true });
        ch.port2.onmessage = null;
        ch.port2.close();
      }
    };
    ch.port2.start?.();

    const portSrv = createNinePPortServer(ch.port1);
    const [a, b] = await Promise.all([
      portSrv.handle(new Uint8Array([0x01])),
      portSrv.handle(new Uint8Array([0x02])),
    ]);
    expect(Array.from(a)).toEqual([0x54]);
    expect(Array.from(b)).toEqual([0x57]);

    let peerErr;
    try {
      await portSrv.handle(new Uint8Array([0xff]));
    } catch (e) {
      peerErr = e;
    }
    expect(peerErr?.message).toMatch(/simulated peer failure/);
    await portSrv.close();
  });
});
