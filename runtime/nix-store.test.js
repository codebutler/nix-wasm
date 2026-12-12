// @ts-nocheck
// Tests for the read-only content-addressed /nix store VFS (Phase E/N1).
// Headless (bun): no kernel, no browser — just the VFS surface server.js drives.
import { test, expect, describe } from "bun:test";
import { createNixStore, createLazyNixStore, isNixStoreEntryName } from "./nix-store.ts";
import { createNinePServer } from "./ninep/server.ts";
import { encode, decode, P9, NOFID, DOTL_VERSION, E } from "./ninep/protocol.ts";

const bytes = (s) => new TextEncoder().encode(s);
const PKG = { name: "cbhello", version: "1.0", files: { "bin/cbhello": bytes("\0asm-fake-wasm") } };
// path within the store backend (the export root maps to /nix in the guest)
const backendPath = (storePath) => storePath.replace(/^\/nix/, "");

describe("nix-store (content-addressed, read-only)", () => {
  test("a package gets a hashed store path: <32 base32>-<name>-<version>", async () => {
    const store = await createNixStore([PKG]);
    expect(store.storePaths.length).toBe(1);
    expect(store.storePaths[0]).toMatch(/^\/nix\/store\/[0-9a-z]{32}-cbhello-1\.0$/);
    // Nix base32 alphabet excludes e, o, t, u.
    const hash = store.storePaths[0].slice("/nix/store/".length, "/nix/store/".length + 32);
    expect(hash).not.toMatch(/[eotu]/);
  });

  test("the package's files are readable through the store", async () => {
    const store = await createNixStore([PKG]);
    const bin = backendPath(store.storePaths[0]) + "/bin/cbhello";
    const st = await store.stat(bin);
    expect(st).toBeTruthy();
    expect(st.type).not.toBe("folder");
    expect(st.size).toBe(PKG.files["bin/cbhello"].length);
    const blob = await store.readBlob(bin);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PKG.files["bin/cbhello"]);
    // /store lists the package dir
    const listed = (await store.list("/store")).map((e) => e.name);
    expect(listed).toEqual([store.storePaths[0].slice("/nix/store/".length)]);
  });

  test("the store is read-only — mutations throw EROFS", async () => {
    const store = await createNixStore([PKG]);
    await expect(store.write("/store/evil", { type: "file", bytes: bytes("x") })).rejects.toThrow(
      /EROFS/,
    );
    await expect(store.mkdir("/store/evil")).rejects.toThrow(/EROFS/);
    const bin = backendPath(store.storePaths[0]) + "/bin/cbhello";
    await expect(store.remove(bin)).rejects.toThrow(/EROFS/);
  });

  test("the hash is content-addressed: deterministic, and content-sensitive", async () => {
    const a = await createNixStore([PKG]);
    const b = await createNixStore([PKG]);
    expect(a.storePaths[0]).toBe(b.storePaths[0]); // same content → same path

    const changed = {
      name: "cbhello",
      version: "1.0",
      files: { "bin/cbhello": bytes("different") },
    };
    const c = await createNixStore([changed]);
    expect(c.storePaths[0]).not.toBe(a.storePaths[0]); // different content → different hash
  });

  test("multi-file packages nest correctly and hash order-independently", async () => {
    const p1 = {
      name: "x",
      version: "0",
      files: { "bin/x": bytes("B"), "share/d.txt": bytes("A") },
    };
    const p2 = {
      name: "x",
      version: "0",
      files: { "share/d.txt": bytes("A"), "bin/x": bytes("B") },
    };
    const s1 = await createNixStore([p1]);
    const s2 = await createNixStore([p2]);
    expect(s1.storePaths[0]).toBe(s2.storePaths[0]); // insertion order doesn't change the hash
    const root = backendPath(s1.storePaths[0]);
    expect((await store_stat(s1, root + "/share/d.txt")).size).toBe(1);
    expect((await store_stat(s1, root + "/bin/x")).size).toBe(1);
  });
});

const store_stat = (s, p) => s.stat(p);

describe("createLazyNixStore (pc#2562 lazy /nix/store mount)", () => {
  const VALID_ENTRY = "0123456789abcdfghijklmnpqrsvwxyz-hello-2.12";

  test("validates Nix base32 store entry names", () => {
    expect(isNixStoreEntryName(VALID_ENTRY)).toBe(true);
    expect(isNixStoreEntryName("0123456789abcdfghijklmnpqrsvwxyz-a")).toBe(true);
    // Rejects forbidden nix-base32 chars (e, o, t, u), short hashes, and slashes
    expect(isNixStoreEntryName("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-bad")).toBe(false);
    expect(isNixStoreEntryName("short-pkg")).toBe(false);
    expect(isNixStoreEntryName(`${VALID_ENTRY}/bin`)).toBe(false);
  });

  test("materializes entries on first lookup, coalesces concurrent reads, and enforces EROFS", async () => {
    let calls = 0;
    const store = createLazyNixStore({
      async materialize(entryName) {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        if (entryName !== VALID_ENTRY) return null;
        return { "bin/hello": bytes("hello-wasm") };
      },
    });

    // Concurrent lookups coalesce to a single materialize() call
    const [st1, st2] = await Promise.all([
      store.stat(`/${VALID_ENTRY}/bin/hello`),
      store.stat(`/${VALID_ENTRY}/bin/hello`),
    ]);
    expect(calls).toBe(1);
    expect(st1?.size).toBe(10);
    expect(st2?.size).toBe(10);
    expect(store.materializedEntries()).toEqual([VALID_ENTRY]);

    // Subsequent reads hit memory with zero additional materialize() calls
    const blob = await store.readBlob(`/${VALID_ENTRY}/bin/hello`);
    expect(new TextDecoder().decode(await blob.arrayBuffer())).toBe("hello-wasm");
    expect(calls).toBe(1);

    // Non-store path never invokes materialize()
    expect(await store.stat("/not-a-store-entry")).toBeNull();
    expect(calls).toBe(1);

    // Missing valid store entry returns null without corrupting materializedEntries
    const missing = "1123456789abcdfghijklmnpqrsvwxyz-missing-1.0";
    expect(await store.stat(`/${missing}`)).toBeNull();
    expect(store.materializedEntries()).toEqual([VALID_ENTRY]);

    // Mutations reject with EROFS
    await expect(store.mkdir("/newdir")).rejects.toThrow(/EROFS/);
    await expect(store.write("/x", { type: "file", bytes: bytes("1") })).rejects.toThrow(/EROFS/);
  });

  test("integrates with createNinePServer for 9P Twalk lazy materialization and RO enforcement", async () => {
    const store = createLazyNixStore({
      async materialize(entryName) {
        if (entryName !== VALID_ENTRY) return null;
        return { "share/msg.txt": bytes("lazy-over-9p") };
      },
    });
    const srv = createNinePServer({ exports: { "/": store }, msize: 512000 });
    const rpc = async (m) => decode(await srv.handle(encode({ tag: 1, ...m }), 4));

    expect(
      (await rpc({ type: P9.Tversion, tag: 0xffff, msize: 512000, version: DOTL_VERSION })).type,
    ).toBe(P9.Rversion);
    expect(
      (await rpc({ type: P9.Tattach, fid: 0, afid: NOFID, uname: "root", aname: "/", n_uname: 0 }))
        .type,
    ).toBe(P9.Rattach);

    const w = await rpc({
      type: P9.Twalk,
      fid: 0,
      newfid: 1,
      wnames: [VALID_ENTRY, "share", "msg.txt"],
    });
    expect(w.type).toBe(P9.Rwalk);
    expect(w.qids.length).toBe(3);

    await rpc({ type: P9.Tlopen, fid: 1, flags: 0 });
    const rd = await rpc({ type: P9.Tread, fid: 1, offset: 0, count: 64 });
    expect(new TextDecoder().decode(rd.data)).toBe("lazy-over-9p");

    const mk = await rpc({ type: P9.Tmkdir, dfid: 0, name: "bad", mode: 0o755, gid: 0 });
    expect(mk.type).toBe(P9.Rlerror);
    expect(mk.ecode).toBe(E.ROFS);
  });
});
