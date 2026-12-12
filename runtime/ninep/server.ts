// 9P2000.L server — a pure VFS↔9P bridge (docs/linux.md §9.3).
//
// Answers decoded 9P request frames against injected backends (the async,
// typed-record `js/vfs` API in production; an in-memory MemVfs under `bun
// test`). One handler per message type, each mapping straight onto a `vfs.*`
// call — there is deliberately NO app-specific special-casing here (the Nix
// cache fault-fetch §11.6 and the desktop control files §10 live in their own
// VFS backends, transparent to this server).
//
// Multi-mount (Phase E/N1): the server exports one or more backends, selected
// at Tattach time by `aname` (what `aname` is for). Multiple guest mounts share
// ONE 9P server, so each `p9_client` is tagged with a connection id (`cid`) —
// supplied by the caller (the virtio-9p host device passes one per device, #10)
// and threaded through `handle(bytes, cid)`. Per-connection state (negotiated
// msize + the fid namespace) is keyed by `cid`, so a second mount no longer
// clobbers the first's msize (Tversion) or collides on fid numbers (both clients
// allocate low fids). `cid` defaults to 0, so a single mount behaves exactly as
// before and existing callers/tests are unaffected.
//
// Identity: the VFS already has stable string inodes (`rec.id`, used elsewhere
// as window instanceKeys). We intern each into a small integer qid.path, so the
// guest kernel's dcache gets identity that survives rename/move for free
// (§9.2). qid.version comes from the record mtime; qid.type from dir/file/link.
//
// This module is dependency-injected and DOM/IDB-free, so the whole request
// path round-trips headless. It speaks bytes in / bytes out via `handle()`; a
// transport (SAB ring in the browser, a fake loopback in tests) feeds it.

import {
  P9,
  QT,
  DT,
  E,
  GETATTR_BASIC,
  DOTL_VERSION,
  encode,
  decode,
  peekTag,
  makeQid,
  packDirent,
} from "./protocol.ts";
import type { Dirent, P9Message, P9Reply, Qid } from "./protocol.ts";

// ── The VFS contract this server consumes ─────────────────────────────────
// The production backend is pc's async typed-record VFS (js/vfs); MemVfs
// (mem-vfs.ts) is the in-memory one the tests use. These describe the subset
// of that API the server actually calls.

/** A record as the VFS reports it from stat/list. */
export interface VfsRecord {
  /** Stable inode id, interned into qid.path (falls back to `path`). */
  id?: string;
  /** "folder" | "alias" (a symlink) | anything else, or none, = a byte file. */
  type?: string;
  name: string;
  path: string;
  modifiedAt?: number;
  size?: number;
  /** Symlink target, for `alias` records. */
  target?: string;
  mime?: string;
  /** Optional POSIX permission bits (low 12 bits, or full st_mode). */
  mode?: number;
  /** Optional POSIX owner uid. */
  uid?: number;
  /** Optional POSIX owner gid. */
  gid?: number;
  /** Optional POSIX hard-link count. */
  nlink?: number;
}

/** Optional POSIX attributes forwarded from 9P Tsetattr. */
export interface VfsSetattrOptions {
  mode?: number;
  uid?: number;
  gid?: number;
  modifiedAt?: number;
}

/** What the server hands to `vfs.write`. */
export interface VfsWriteRecord {
  type: string;
  blob?: Blob;
  bytes?: Uint8Array<ArrayBuffer>;
  body?: string;
  mime?: string;
  size?: number;
  target?: string;
}

/** Options the server passes to `vfs.openWrite`. */
export interface VfsOpenWriteOptions {
  append: boolean;
  mime: string;
  versioning: boolean;
  deferPersistence: boolean;
}

/** A streaming writer from `vfs.openWrite` (one logical file that grows). */
export interface VfsWriter {
  /** Bytes written so far — the offset the next sequential write lands at. */
  readonly size: number;
  write(bytes: Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

/** A backend the server can export. Results of the mutators are unused. */
export interface NinePVfs {
  stat(path: string): Promise<VfsRecord | null>;
  list(path: string): Promise<VfsRecord[]>;
  readBlob(path: string): Promise<Blob>;
  write(path: string, record: VfsWriteRecord): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
  remove(path: string): Promise<unknown>;
  move(srcPath: string, dstPath: string): Promise<unknown>;
  openWrite?(path: string, opts: VfsOpenWriteOptions): Promise<VfsWriter>;
  /** Optional POSIX hard link creation (9P Tlink). */
  link?(srcPath: string, dstPath: string): Promise<unknown>;
  /** Optional POSIX metadata update (9P Tsetattr mode/uid/gid/mtime). */
  setattr?(path: string, attrs: VfsSetattrOptions): Promise<unknown>;
}

/** An export: a bare VFS, or a VFS rooted at a subpath. */
export type NinePExport = NinePVfs | { vfs: NinePVfs; root?: string };

/** Options for createNinePServer. */
export interface NinePServerOptions {
  vfs?: NinePVfs;
  root?: string;
  exports?: Record<string, NinePExport>;
  msize?: number;
  uid?: number;
  gid?: number;
  trace?: (line: string) => void;
}

/** The server returned by createNinePServer. */
export interface NinePServer {
  handle(reqBytes: Uint8Array, cid?: number): Promise<Uint8Array>;
  /** The msize most recently negotiated by any connection's Tversion. */
  readonly msize: number;
  stats(): { fids: number; qids: number; conns: number };
}

// A fid's state: its path and backend (set at Tattach, inherited through
// Twalk), plus what Tlopen/Tlcreate attach to it.
interface Fid {
  path: string;
  vfs: NinePVfs;
  opened?: boolean;
  dirents?: Dirent[] | null;
  writer?: VfsWriter | null;
  /** The path this fid's deferred writer owns (see closeConflictingWriter). */
  writerPath?: string | null;
}

// Per-connection (cid) state: negotiated msize + the fid namespace.
interface Conn {
  msize: number;
  fids: Map<number, Fid>;
}

/** Reverse opcode → name map, for the opt-in RPC tracer (createNinePServer). */
const P9_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(P9).map(([k, v]) => [v, k]),
);

// Linux V9FS_MAGIC, reported by Tstatfs.
const V9FS_MAGIC = 0x01021997;
// Tsetattr.valid bits (9P2000.L P9_SETATTR_*).
const SETATTR_MODE = 0x00000001;
const SETATTR_UID = 0x00000002;
const SETATTR_GID = 0x00000004;
const SETATTR_SIZE = 0x00000008;
const SETATTR_MTIME = 0x00000020;
const SETATTR_MTIME_SET = 0x00000100;
// open(2) O_TRUNC flag (Linux value), honored on Tlopen.
const O_TRUNC = 0x200;

// Map a thrown VFS error to a Linux errno for Rlerror. Server-originated
// errors carry `.p9errno` directly; VFS errors carry `.code` (or a
// "CODE: msg" string), matching js/vfs/index.js.
const CODE_TO_ERRNO: Record<string, number> = {
  EPERM: E.PERM,
  ENOENT: E.NOENT,
  EIO: E.IO,
  EBADF: E.BADF,
  EACCES: E.ACCES,
  EEXIST: E.EXIST,
  EXDEV: E.XDEV,
  ENODEV: E.NODEV,
  ENOTDIR: E.NOTDIR,
  EISDIR: E.ISDIR,
  EINVAL: E.INVAL,
  EROFS: E.ROFS,
  ENOTEMPTY: E.NOTEMPTY,
  ENOSYS: E.NOSYS,
  EOPNOTSUPP: E.OPNOTSUPP,
  ENOTSUP: E.OPNOTSUPP,
  ENAMETOOLONG: E.NAMETOOLONG,
};

function p9err(errno: number): Error & { p9errno: number } {
  return Object.assign(new Error("9p errno " + errno), { p9errno: errno });
}

function errnoFromError(e: unknown): number {
  if (typeof e !== "object" || e === null) return E.IO;
  if ("p9errno" in e && typeof e.p9errno === "number") return e.p9errno;
  let code: unknown = "code" in e ? e.code : undefined;
  if (!code && "message" in e && typeof e.message === "string") {
    const m = e.message.match(/^([A-Z]+):/);
    if (m) code = m[1];
  }
  if (code && CODE_TO_ERRNO[String(code)] != null) return CODE_TO_ERRNO[String(code)];
  return E.IO;
}

// ── path helpers (single-component walk, like the kernel's per-name walk) ──
function parentOf(p: string): string {
  if (p === "/" || p === "") return "/";
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}
function joinName(base: string, seg: string): string {
  if (seg === "" || seg === ".") return base;
  if (seg === "..") return parentOf(base);
  if (seg.includes("/")) throw p9err(E.INVAL);
  return base === "/" ? "/" + seg : base + "/" + seg;
}
function joinPath(base: string, rel: string): string {
  let cur = base;
  for (const s of String(rel || "").split("/")) {
    if (s) cur = joinName(cur, s);
  }
  return cur;
}
// Normalize an attach name to an export key: leading slashes stripped, so the
// guest's `aname=/` and `aname=nix` (or `aname=/nix`) match the keys the host
// registers. "/" stays "/" (the default/root export).
function normAname(a: string | null | undefined): string {
  const s = String(a == null ? "/" : a).replace(/^\/+/, "");
  return s === "" ? "/" : s;
}

function concatBytes(arrs: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

const enc = new TextEncoder();

// The backend test addExport uses: a callable `stat` (see the note there).
function isVfsBackend(val: NinePExport): val is NinePVfs {
  return !!val && typeof (val as NinePVfs).stat === "function";
}

/**
 * Create a 9P2000.L server bound to one or more VFS backends.
 *
 * Back-compat: `{ vfs, root }` registers a single backend at the root aname.
 * Multi-export: `{ exports: { "/": userVfs, "nix": storeVfs, … } }` registers
 * several; the guest picks one per mount via the 9P `aname` mount option. A
 * value may be a bare VFS or `{ vfs, root }`.
 */
export function createNinePServer(opts: NinePServerOptions): NinePServer {
  const maxMsize = opts.msize || 65536;
  const uid = opts.uid ?? 0;
  const gid = opts.gid ?? 0;
  // Opt-in host-side RPC tracer (off unless opts.trace is set). See traceRpc.
  const trace = opts.trace;

  // aname (normalized) → { vfs, root }. Tattach selects by aname.
  const exportsByName: Map<string, { vfs: NinePVfs; root: string }> = new Map();
  const addExport = (name: string, val: NinePExport) => {
    // Detect a backend by its VFS surface (callable stat), NOT by a `.vfs`
    // property: the real js/vfs module namespace itself exports a `vfs` symbol
    // (and withCtlDevice mirrors it), so `.vfs`-presence duck-typing grabbed
    // that inner export as the backend — readBlob broke and 9P writes silently
    // zero-filled (caught by writes.mjs against realvfs.html; MemVfs has no
    // `.vfs`, so unit tests never saw it).
    const e = isVfsBackend(val) ? { vfs: val, root: "/" } : { vfs: val.vfs, root: val.root || "/" };
    exportsByName.set(normAname(name), e);
  };
  if (opts.exports) {
    for (const [name, val] of Object.entries(opts.exports)) addExport(name, val);
  } else if (opts.vfs) {
    addExport("/", { vfs: opts.vfs, root: opts.root || "/" });
  }
  // Undefined only for a server given no backend at all; Tattach then fails.
  const defaultExport: { vfs: NinePVfs; root: string } | undefined =
    exportsByName.get("/") || [...exportsByName.values()][0];

  // Pick the backend + its root path for a Tattach `aname`. A registered export
  // wins; otherwise fall back to treating `aname` as a subpath of the default
  // export (the pre-multi-export behavior), so a single-backend server keeps
  // honoring `aname=/sub` mounts.
  function resolveAttach(aname: string): { vfs: NinePVfs; path: string } {
    const exp = exportsByName.get(normAname(aname));
    if (exp) return { vfs: exp.vfs, path: exp.root };
    // No backend: this used to crash on the missing export, which handle()
    // turned into Rlerror(EIO); a plain Error maps to the same errno.
    if (!defaultExport) throw new Error("9p: no backend to attach " + aname);
    const base = defaultExport.root || "/";
    const path = !aname || aname === "/" ? base : joinPath(base, aname);
    return { vfs: defaultExport.vfs, path };
  }

  let negotiatedMsize = maxMsize;

  // inode-id (string) → interned qid.path (small int), stable per session.
  // Shared across connections — identity is content/inode-based, so the same
  // file seen through two mounts gets the same qid.path (correct).
  const qidPaths: Map<string, number> = new Map();
  let qidSeq = 1;
  function qidPathFor(inode: string): number {
    const k = String(inode);
    let v = qidPaths.get(k);
    if (v == null) {
      v = qidSeq++;
      qidPaths.set(k, v);
    }
    return v;
  }

  // Per-connection (cid) state: negotiated msize + the fid namespace. Two guest
  // mounts share one ring but get isolated fid tables here, keyed by cid.
  // fid → { path, vfs, opened?, dirents? } — the fid carries its backend, set
  // at Tattach and inherited through Twalk.
  const conns: Map<number, Conn> = new Map();
  function conn(cid: number): Conn {
    let c = conns.get(cid);
    if (!c) {
      c = { msize: maxMsize, fids: new Map() };
      conns.set(cid, c);
    }
    return c;
  }
  function getFid(cid: number, fid: number): Fid {
    const f = conn(cid).fids.get(fid);
    if (!f) throw p9err(E.BADF);
    return f;
  }

  // A path the handler just created must stat. If the backend lost it, fail
  // the request (Rlerror EIO, as the old crash in qidOf did) with a clear error.
  function created(rec: VfsRecord | null, path: string): VfsRecord {
    if (!rec) throw new Error("9p: " + path + " is missing right after it was created");
    return rec;
  }
  function qidOf(rec: VfsRecord): Qid {
    const t = rec.type === "folder" ? QT.DIR : rec.type === "alias" ? QT.SYMLINK : QT.FILE;
    const version = Math.floor((rec.modifiedAt ?? 0) / 1000) >>> 0;
    return makeQid(t, version, qidPathFor(rec.id ?? rec.path));
  }
  function dtypeOf(rec: VfsRecord): number {
    return rec.type === "folder" ? DT.DIR : rec.type === "alias" ? DT.LNK : DT.REG;
  }
  function modeOf(rec: VfsRecord): number {
    const typeBits = rec.type === "folder" ? 0o040000 : rec.type === "alias" ? 0o120000 : 0o100000;
    if (typeof rec.mode === "number") {
      return typeBits | (rec.mode & 0o7777);
    }
    if (rec.type === "folder") return 0o040000 | 0o755;
    if (rec.type === "alias") return 0o120000 | 0o777;
    // Regular files default to executable (0755) when the backend tracks no
    // per-file mode bits, so programs in plain VFS exports can still be exec'd.
    return 0o100000 | 0o755;
  }
  async function sizeOf(vfs: NinePVfs, rec: VfsRecord): Promise<number> {
    if (rec.type === "folder") return 0;
    if (rec.type === "alias") return rec.target ? enc.encode(rec.target).length : 0;
    if (typeof rec.size === "number") return rec.size;
    try {
      return (await vfs.readBlob(rec.path)).size;
    } catch {
      return 0;
    }
  }

  async function readBytes(vfs: NinePVfs, path: string): Promise<Uint8Array> {
    try {
      const blob = await vfs.readBlob(path);
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      return new Uint8Array(0);
    }
  }
  // Backends without openWrite() use read-modify-write of the whole record.
  // Byte writes from Linux land as a `file` record regardless of the prior
  // type — Linux is byte-oriented; typed editors own their own save paths.
  async function writeBytes(
    vfs: NinePVfs,
    path: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    await vfs.write(path, {
      type: "file",
      blob: new Blob([bytes]),
      mime: "application/octet-stream",
      size: bytes.length,
    });
  }

  // pc's IndexedDB VFS exposes openWrite() so sequential guest writes can
  // append Blob parts without reading and rewriting the complete file for
  // every 9P packet. Keep the writer on the fid: Linux normally sends cp(1)
  // output as monotonically increasing Twrites and Tclunk is the close seam.
  //
  // Only one deferred writer may own a backend/path at a time. A second fid
  // must first make the previous writer durable, then reopen from those bytes;
  // otherwise two independent Blob snapshots can clunk in the opposite order
  // and silently replace each other's writes.
  const writerOwners = new WeakMap<NinePVfs, Map<string, Fid>>();

  function ownersFor(vfs: NinePVfs): Map<string, Fid> {
    let owners = writerOwners.get(vfs);
    if (!owners) {
      owners = new Map();
      writerOwners.set(vfs, owners);
    }
    return owners;
  }

  async function closeWriter(f: Fid): Promise<void> {
    const writer = f?.writer;
    const path = f?.writerPath;
    f.writer = null;
    f.writerPath = null;
    if (path) {
      const owners = ownersFor(f.vfs);
      if (owners.get(path) === f) owners.delete(path);
    }
    if (writer) await writer.close();
  }

  async function closeConflictingWriter(f: Fid): Promise<void> {
    const owner = ownersFor(f.vfs).get(f.path);
    if (owner && owner !== f) await closeWriter(owner);
  }

  async function openWriter(f: Fid, append: boolean): Promise<VfsWriter | null> {
    if (typeof f.vfs.openWrite !== "function") return null;
    await closeConflictingWriter(f);
    await closeWriter(f);
    f.writer = await f.vfs.openWrite(f.path, {
      append,
      mime: "application/octet-stream",
      versioning: false,
      deferPersistence: true,
    });
    f.writerPath = f.path;
    ownersFor(f.vfs).set(f.path, f);
    return f.writer;
  }

  // Build the dirent list for an open directory, including synthetic "." and
  // "..". Offsets are 1-based cookies the client passes back to resume.
  async function loadDirents(vfs: NinePVfs, dirPath: string): Promise<Dirent[]> {
    const self = await vfs.stat(dirPath);
    if (!self) throw p9err(E.NOENT);
    const parent = (await vfs.stat(parentOf(dirPath))) || self;
    const kids = await vfs.list(dirPath);
    const entries = [
      { name: ".", rec: self },
      { name: "..", rec: parent },
      ...kids.map((k) => ({ name: k.name, rec: k })),
    ];
    return entries.map((e, i) => ({
      qid: qidOf(e.rec),
      type: dtypeOf(e.rec),
      name: e.name,
      offset: i + 1,
    }));
  }

  // ── per-message handlers → { type: R*, …fields } (tag added by handle) ──
  async function dispatch(cid: number, m: P9Message): Promise<P9Reply> {
    switch (m.type) {
      case P9.Tversion: {
        const c = conn(cid);
        c.msize = Math.min(m.msize || 8192, maxMsize);
        await Promise.all([...c.fids.values()].map(closeWriter));
        c.fids.clear(); // Tversion resets this connection's state
        negotiatedMsize = c.msize;
        const version = String(m.version || "").startsWith("9P2000.L") ? DOTL_VERSION : "unknown";
        return { type: P9.Rversion, msize: c.msize, version };
      }

      case P9.Tattach: {
        const { vfs, path } = resolveAttach(m.aname);
        const rec = await vfs.stat(path);
        if (!rec) throw p9err(E.NOENT);
        conn(cid).fids.set(m.fid, { path, vfs });
        return { type: P9.Rattach, qid: qidOf(rec) };
      }

      case P9.Twalk: {
        const f = getFid(cid, m.fid);
        const vfs = f.vfs;
        let cur = f.path;
        const qids: Qid[] = [];
        for (let i = 0; i < m.wnames.length; i++) {
          const next = joinName(cur, m.wnames[i]);
          const rec = await vfs.stat(next);
          if (!rec) {
            if (i === 0) throw p9err(E.NOENT);
            break; // partial walk: return collected qids, don't bind newfid
          }
          qids.push(qidOf(rec));
          cur = next;
        }
        // Bind newfid only on a full walk (incl. the nwname===0 clone). The new
        // fid inherits the parent's backend.
        if (qids.length === m.wnames.length) conn(cid).fids.set(m.newfid, { path: cur, vfs });
        return { type: P9.Rwalk, qids };
      }

      case P9.Tgetattr: {
        const f = getFid(cid, m.fid);
        const rec = await f.vfs.stat(f.path);
        if (!rec) throw p9err(E.NOENT);
        const size = await sizeOf(f.vfs, rec);
        const ms = rec.modifiedAt ?? 0;
        const sec = Math.floor(ms / 1000);
        const nsec = (ms % 1000) * 1_000_000;
        return {
          type: P9.Rgetattr,
          valid: GETATTR_BASIC,
          qid: qidOf(rec),
          mode: modeOf(rec),
          uid: rec.uid ?? uid,
          gid: rec.gid ?? gid,
          nlink: rec.nlink ?? (rec.type === "folder" ? 2 : 1),
          rdev: 0,
          size,
          blksize: 4096,
          blocks: Math.ceil(size / 512),
          atime_sec: sec,
          atime_nsec: nsec,
          mtime_sec: sec,
          mtime_nsec: nsec,
          ctime_sec: sec,
          ctime_nsec: nsec,
          btime_sec: 0,
          btime_nsec: 0,
          gen: 0,
          data_version: 0,
        };
      }

      case P9.Tsetattr: {
        const f = getFid(cid, m.fid);
        if (m.valid & SETATTR_SIZE) {
          if (f.writer && m.size <= f.writer.size) {
            await f.writer.truncate(m.size);
          } else {
            await closeWriter(f);
            const rec = await f.vfs.stat(f.path);
            if (rec && rec.type !== "folder") {
              const cur = await readBytes(f.vfs, f.path);
              const out = new Uint8Array(m.size);
              out.set(cur.subarray(0, Math.min(cur.length, m.size)));
              await writeBytes(f.vfs, f.path, out);
            }
          }
        }
        if (typeof f.vfs.setattr === "function") {
          const attrs: VfsSetattrOptions = {};
          if (m.valid & SETATTR_MODE) attrs.mode = m.mode & 0o7777;
          if (m.valid & SETATTR_UID) attrs.uid = m.uid >>> 0;
          if (m.valid & SETATTR_GID) attrs.gid = m.gid >>> 0;
          if (m.valid & SETATTR_MTIME) {
            attrs.modifiedAt =
              m.valid & SETATTR_MTIME_SET
                ? m.mtime_sec * 1000 + Math.floor(m.mtime_nsec / 1_000_000)
                : Date.now();
          }
          if (Object.keys(attrs).length > 0) {
            await f.vfs.setattr(f.path, attrs);
          }
        }
        return { type: P9.Rsetattr };
      }

      case P9.Tlopen: {
        const f = getFid(cid, m.fid);
        const rec = await f.vfs.stat(f.path);
        if (!rec) throw p9err(E.NOENT);
        // Honor O_TRUNC: empty the file on open (what `>` redirection does).
        // Best-effort — a read-only target just stays as-is.
        if (m.flags & O_TRUNC && rec.type !== "folder") {
          try {
            if (!(await openWriter(f, false))) {
              await writeBytes(f.vfs, f.path, new Uint8Array(0));
            }
          } catch {
            /* RO / device */
          }
        } else if (rec.type !== "folder") {
          try {
            await openWriter(f, true);
          } catch {
            /* Backend has no writable streaming path; Twrite maps the error. */
          }
        }
        f.opened = true;
        f.dirents = rec.type === "folder" ? await loadDirents(f.vfs, f.path) : null;
        return { type: P9.Rlopen, qid: qidOf(rec), iounit: 0 };
      }

      case P9.Tlcreate: {
        const f = getFid(cid, m.fid); // a dir fid; becomes the new file on success
        const path = joinName(f.path, m.name);
        await closeWriter(f);
        f.path = path;
        if (!(await openWriter(f, false))) {
          await writeBytes(f.vfs, path, new Uint8Array(0));
        }
        const rec = await f.vfs.stat(path);
        f.opened = true;
        f.dirents = null;
        return { type: P9.Rlcreate, qid: qidOf(created(rec, path)), iounit: 0 };
      }

      case P9.Tmkdir: {
        const f = getFid(cid, m.dfid);
        const path = joinName(f.path, m.name);
        await f.vfs.mkdir(path);
        const rec = await f.vfs.stat(path);
        return { type: P9.Rmkdir, qid: qidOf(created(rec, path)) };
      }

      case P9.Tsymlink: {
        const f = getFid(cid, m.fid);
        const path = joinName(f.path, m.name);
        await f.vfs.write(path, { type: "alias", target: m.symtgt });
        const rec = await f.vfs.stat(path);
        return { type: P9.Rsymlink, qid: qidOf(created(rec, path)) };
      }

      case P9.Treadlink: {
        const f = getFid(cid, m.fid);
        const rec = await f.vfs.stat(f.path);
        if (!rec || rec.type !== "alias") throw p9err(E.INVAL);
        return { type: P9.Rreadlink, target: rec.target || "" };
      }

      case P9.Tread: {
        const f = getFid(cid, m.fid);
        const rec = await f.vfs.stat(f.path);
        if (!rec) throw p9err(E.NOENT);
        if (rec.type === "folder") throw p9err(E.ISDIR);
        const buf = await readBytes(f.vfs, f.path);
        const start = Math.min(m.offset, buf.length);
        const end = Math.min(buf.length, start + m.count);
        return { type: P9.Rread, data: buf.subarray(start, end).slice() };
      }

      case P9.Twrite: {
        const f = getFid(cid, m.fid);
        const data = m.data;
        await closeConflictingWriter(f);
        // A conflicting fid may have closed this fid's deferred writer. Reopen
        // at the now-durable EOF when the guest continues sequentially.
        if (!f.writer && typeof f.vfs.openWrite === "function") {
          const rec = await f.vfs.stat(f.path);
          const size = rec ? await sizeOf(f.vfs, rec) : 0;
          if (m.offset === size) await openWriter(f, true);
        }
        if (f.writer && m.offset === f.writer.size) {
          await f.writer.write(data);
          return { type: P9.Rwrite, count: data.length };
        }
        // A seek/random write cannot use the append-only seam. Close it and
        // preserve the existing read-modify-write behavior for that fid.
        await closeWriter(f);
        const cur = await readBytes(f.vfs, f.path);
        const out = new Uint8Array(Math.max(cur.length, m.offset + data.length));
        out.set(cur);
        out.set(data, m.offset);
        await writeBytes(f.vfs, f.path, out); // throws EROFS on a read-only path → Rlerror
        return { type: P9.Rwrite, count: data.length };
      }

      case P9.Treaddir: {
        const f = getFid(cid, m.fid);
        if (!f.dirents || m.offset === 0) f.dirents = await loadDirents(f.vfs, f.path);
        const out: Uint8Array[] = [];
        let total = 0;
        for (const d of f.dirents) {
          if (d.offset <= m.offset) continue; // already delivered
          const packed = packDirent(d);
          if (total + packed.length > m.count) break;
          out.push(packed);
          total += packed.length;
        }
        return { type: P9.Rreaddir, data: concatBytes(out) };
      }

      case P9.Tclunk: {
        await closeWriter(getFid(cid, m.fid));
        conn(cid).fids.delete(m.fid);
        return { type: P9.Rclunk };
      }

      case P9.Tremove: {
        const f = getFid(cid, m.fid);
        await closeWriter(f);
        await f.vfs.remove(f.path);
        conn(cid).fids.delete(m.fid); // remove clunks the fid even on success
        return { type: P9.Rremove };
      }

      case P9.Tunlinkat: {
        const f = getFid(cid, m.dirfid);
        await f.vfs.remove(joinName(f.path, m.name));
        return { type: P9.Runlinkat };
      }

      case P9.Trename: {
        const f = getFid(cid, m.fid);
        const d = getFid(cid, m.dfid);
        const dst = joinName(d.path, m.name);
        await closeWriter(f);
        await f.vfs.move(f.path, dst);
        f.path = dst;
        return { type: P9.Rrename };
      }

      case P9.Trenameat: {
        const od = getFid(cid, m.olddirfid);
        const nd = getFid(cid, m.newdirfid);
        await od.vfs.move(joinName(od.path, m.oldname), joinName(nd.path, m.newname));
        return { type: P9.Rrenameat };
      }

      case P9.Tstatfs: {
        getFid(cid, m.fid);
        return {
          type: P9.Rstatfs,
          fstype: V9FS_MAGIC,
          bsize: 4096,
          blocks: 1 << 20,
          bfree: 1 << 20,
          bavail: 1 << 20,
          files: 1 << 16,
          ffree: 1 << 16,
          fsid: 0,
          namelen: 255,
        };
      }

      case P9.Tflush:
        return { type: P9.Rflush };

      case P9.Tfsync: {
        const f = getFid(cid, m.fid);
        if (f.writer) await f.writer.flush();
        return { type: P9.Rfsync };
      }

      // Byte-range locks. v9fs arbitrates locks LOCALLY first
      // (locks_lock_file_wait in v9fs_file_do_lock) and then notifies the
      // server, so with one client per export (each guest mount is its own
      // connection) always granting is correct: every real contention is
      // between guest processes, and the guest kernel already resolved it.
      // Without these handlers flock/fcntl on a 9P mount fail outright —
      // which breaks sqlite (the Nix db, Phase E/N2).
      case P9.Tlock: {
        getFid(cid, m.fid);
        return { type: P9.Rlock, status: 0 }; // P9_LOCK_SUCCESS
      }

      case P9.Tgetlock: {
        getFid(cid, m.fid);
        // "No conflicting lock": type F_UNLCK; echo the probe's range back.
        return {
          type: P9.Rgetlock,
          locktype: 2, // P9_LOCK_TYPE_UNLCK
          start: m.start,
          length: m.length,
          proc_id: m.proc_id,
          client_id: m.client_id || "",
        };
      }

      case P9.Tlink: {
        const d = getFid(cid, m.dfid);
        const f = getFid(cid, m.fid);
        if (d.vfs !== f.vfs) throw p9err(E.XDEV);
        if (typeof d.vfs.link !== "function") throw p9err(E.OPNOTSUPP);
        await closeWriter(f);
        await d.vfs.link(f.path, joinName(d.path, m.name));
        return { type: P9.Rlink };
      }

      // Txattrwalk: overlayfs and 9p xattr probes ask for extended attributes.
      // Report absent (ENODATA) on basic VFS backends so callers treat attrs
      // as unset rather than failing with EINVAL.
      case P9.Txattrwalk:
        throw p9err(E.NODATA);

      // Txattrcreate: when CONFIG_9P_FS_POSIX_ACL / CONFIG_9P_FS_SECURITY are
      // enabled, the kernel may issue Txattrcreate. Report EOPNOTSUPP cleanly
      // on basic VFS backends (full xattr support lives in pc's NinePRootServer).
      case P9.Txattrcreate:
        throw p9err(E.OPNOTSUPP);

      default:
        throw p9err(E.NOSYS);
    }
  }

  // #151 diagnostic: format one request/reply pair at the host<->guest choke
  // point. This is the single place that answers "does the guest actually
  // ISSUE this RPC, and what does the host reply?" — the exact question that
  // localizes 9P file I/O failing under the software MMU: a write of /Home/x
  // that produces a host-side Twrite(fid,path,count) → Rwrite means the guest
  // issued it and the fault is transport/copy-back; NO Twrite reaching the host
  // (only Twalk/Tlcreate, or an Rlerror) means the guest faulted before issuing
  // it (user-page pinning under the softmmu). Formatting only — never affects
  // behavior; the whole path is skipped unless opts.trace is set.
  function peekFidPath(cid: number, fid: number): string {
    const c = conns.get(cid);
    const f = c && c.fids.get(fid);
    return f ? f.path : "?";
  }
  function traceRpc(out: (line: string) => void, cid: number, m: P9Message, reply: P9Reply): void {
    const req = P9_NAMES[m.type] || `T#${m.type}`;
    const rep = P9_NAMES[reply.type] || `R#${reply.type}`;
    let d = "";
    switch (m.type) {
      case P9.Twalk:
        d = `fid=${m.fid}->${m.newfid} [${(m.wnames || []).join("/")}]`;
        break;
      case P9.Tlcreate:
        d = `dfid=${m.fid} name=${m.name} path=${peekFidPath(cid, m.fid)}`;
        break;
      case P9.Tlopen:
        d = `fid=${m.fid} path=${peekFidPath(cid, m.fid)} flags=0x${(m.flags >>> 0).toString(16)}`;
        break;
      case P9.Twrite:
        d = `fid=${m.fid} path=${peekFidPath(cid, m.fid)} off=${m.offset} count=${m.data ? m.data.length : 0}`;
        break;
      case P9.Tread:
        d = `fid=${m.fid} path=${peekFidPath(cid, m.fid)} off=${m.offset} count=${m.count}`;
        break;
      default:
        if ("fid" in m && m.fid !== undefined) d = `fid=${m.fid}`;
    }
    let r = "";
    if (reply.type === P9.Rlerror) r = ` errno=${reply.ecode}`;
    else if (reply.type === P9.Rwrite) r = ` count=${reply.count}`;
    else if (reply.type === P9.Rread) r = ` bytes=${reply.data ? reply.data.length : 0}`;
    out(`cid=${cid} tag=${m.tag} ${req}(${d}) -> ${rep}${r}`);
  }

  /**
   * Service one request frame → one reply frame. Never throws: VFS / handler
   * errors become Rlerror(errno). `cid` is the connection id (one per guest
   * mount, supplied by the transport); it defaults to 0 so a single-mount
   * caller behaves exactly as before.
   */
  async function handle(reqBytes: Uint8Array, cid: number = 0): Promise<Uint8Array> {
    let m: P9Message;
    try {
      m = decode(reqBytes);
    } catch {
      return encode({ type: P9.Rlerror, tag: peekTag(reqBytes), ecode: E.INVAL });
    }
    try {
      const reply = await dispatch(cid, m);
      reply.tag = m.tag;
      if (trace) traceRpc(trace, cid, m, reply);
      return encode(reply);
    } catch (err) {
      const ecode = errnoFromError(err);
      if (trace) traceRpc(trace, cid, m, { type: P9.Rlerror, ecode });
      return encode({ type: P9.Rlerror, tag: m.tag, ecode });
    }
  }

  return {
    handle,
    get msize() {
      return negotiatedMsize;
    },
    stats() {
      let fids = 0;
      for (const c of conns.values()) fids += c.fids.size;
      return { fids, qids: qidPaths.size, conns: conns.size };
    },
  };
}
