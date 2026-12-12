// nix-store.js — a read-only, content-addressed store VFS for `/nix` (Phase E/N1,
// docs/linux.md §3). It's a 9P backend (the async typed-record VFS surface
// server.js consumes: stat/list/readBlob, EROFS on every mutation), served on
// its own mount via the multi-export server (aname=nix → here). The guest mounts
// it at /nix, so a store path /nix/store/<hash>-<name>-<ver>/bin/<prog> resolves
// here and execs straight off the mount (Phase C proved exec-from-9P-VFS).
//
// "Store" semantics, the parts that matter and the parts deferred:
//   - Content-addressed + immutable: each package's directory name carries a
//     hash of its contents, and the whole tree is read-only (writes → EROFS),
//     the Nix invariant. The hash is a real SHA-256 of a deterministic
//     serialization, Nix-base32-encoded — *our* scheme, self-consistent end to
//     end. Byte-exact Nix NAR hashing only matters once we consume/produce a
//     real binary cache, which is N2.5; not needed to lay down + run a seeded
//     store now.
//   - In-memory, re-seeded each boot: the N1 store is derived from committed
//     package data, so there's nothing mutable to persist yet. OPFS-backed
//     persistence belongs at N2.5, when substitution starts *writing* new store
//     paths that must survive a reload. The interface here (read-only CAS, its
//     own mount) is the durable part; the backing swaps in later.
//
// Built on MemVfs (js/linux/ninep/mem-vfs.js) for the in-memory tree, with
// readOnlyPrefixes=["/"] so the whole store rejects writes.

import { MemVfs } from "./ninep/mem-vfs.ts";
import type { MemSeedTree } from "./ninep/mem-vfs.ts";
import type { NinePVfs } from "./ninep/server.ts";

/** One package's files: path-within-the-package (e.g. "bin/cbhello") → bytes. */
export type NixPackageFiles = Record<string, Uint8Array<ArrayBuffer>>;

/** The read-only store VFS, plus the absolute guest paths it created. */
export interface NixStoreVfs extends NinePVfs {
  rename(): Promise<never>;
  isWritablePath(): boolean;
  storePaths: string[];
}

// Nix's base32 alphabet (RFC 4648 minus e, o, t, u). We use it MSB-first over
// the leading SHA-256 bytes — deterministic + content-addressed; not the exact
// nixbase32 byte-reversal (that's an N2.5 cache-compat concern).
const NIX_B32 = "0123456789abcdfghijklmnpqrsvwxyz";
const HASH_LEN = 32; // store-path hash length, like Nix (32 base32 chars = 160 bits)

function base32(bytes: Uint8Array, len: number): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length && out.length < len; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < len) {
      bits -= 5;
      out += NIX_B32[(value >>> bits) & 31];
      value &= (1 << bits) - 1; // keep only the still-pending low bits
    }
  }
  while (out.length < len) out += NIX_B32[0];
  return out;
}

const enc = new TextEncoder();

// Deterministic serialization of a package's files → SHA-256 → base32. Sorting
// the paths makes the hash independent of insertion order.
async function contentHash(files: NixPackageFiles): Promise<string> {
  const names = Object.keys(files).sort();
  const parts = [];
  for (const name of names) {
    const bytes = files[name];
    const head = enc.encode(name + "\0" + bytes.length + "\0");
    parts.push(head, bytes);
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return base32(digest, HASH_LEN);
}

// Expand a flat { "bin/cbhello": bytes } map into a nested folder tree the
// MemVfs seed format understands ({ bin: { cbhello: bytes } }).
function buildTree(files: NixPackageFiles): MemSeedTree {
  const root: MemSeedTree = {};
  for (const [path, bytes] of Object.entries(files)) {
    const segs = path.split("/").filter(Boolean);
    let cur = root;
    for (let i = 0; i < segs.length - 1; i++) {
      cur[segs[i]] = cur[segs[i]] || {};
      cur = cur[segs[i]] as MemSeedTree; // a segment before the last is a folder
    }
    cur[segs[segs.length - 1]] = bytes;
  }
  return root;
}

function erofs(op: string) {
  // server.js maps .code → Linux errno (E.ROFS)
  return Object.assign(new Error("EROFS: " + op + " on a read-only store"), { code: "EROFS" });
}

/**
 * Build a read-only content-addressed store VFS for `/nix`.
 *
 * @param packages each package's `files` maps a path-within-the-package (e.g. "bin/cbhello")
 *   to its bytes.
 * @returns a VFS (stat/list/readBlob + EROFS mutations) whose tree
 *   is rooted at `/nix` (so `/store/<path>` here is `/nix/store/<path>` in the
 *   guest), plus a `storePaths` array of the absolute guest paths created.
 */
export async function createNixStore(
  packages: Array<{ name: string; version?: string; files: NixPackageFiles }> = [],
): Promise<NixStoreVfs> {
  const store: MemSeedTree = {};
  const storePaths: string[] = [];
  for (const pkg of packages) {
    const hash = await contentHash(pkg.files);
    const dir = `${hash}-${pkg.name}${pkg.version ? "-" + pkg.version : ""}`;
    store[dir] = buildTree(pkg.files);
    storePaths.push(`/nix/store/${dir}`);
  }
  // Mounted at /nix (aname=nix), so the export root maps to /nix: the tree is
  // { store: … } → /store/… here is /nix/store/… in the guest.
  const tree = MemVfs.from({ store });
  // The store owns its read-only invariant — every mutation rejects with EROFS,
  // rather than leaning on MemVfs's prefix mechanism (which doesn't special-case
  // a "/" root). Reads forward to the in-memory tree.
  return {
    stat: (p: string) => tree.stat(p),
    list: (p: string) => tree.list(p),
    readBlob: (p: string) => tree.readBlob(p),
    async write() {
      throw erofs("write");
    },
    async mkdir() {
      throw erofs("mkdir");
    },
    async move() {
      throw erofs("move");
    },
    async rename() {
      throw erofs("rename");
    },
    async remove() {
      throw erofs("remove");
    },
    isWritablePath: () => false,
    storePaths,
  };
}

// Nix store entry directory names: 32 nix-base32 chars, hyphen, non-empty name.
const STORE_ENTRY_RE = /^[0-9a-df-np-sv-z]{32}-[^/]+$/;

/** Check whether a single path segment looks like a Nix store entry (`<hash>-<name>`). */
export function isNixStoreEntryName(segment: string): boolean {
  return STORE_ENTRY_RE.test(segment);
}

export interface LazyNixStoreOptions {
  /** Pre-populated store entries keyed by `<hash>-<name>` -> relative files map or tree. */
  initialEntries?: Record<string, NixPackageFiles | MemSeedTree>;
  /**
   * Lazy materialization callback invoked on first lookup miss for a valid
   * `<hash>-<name>` store entry. Concurrent lookups for the same entry are
   * coalesced into a single invocation. Return a flat `NixPackageFiles` map or
   * nested `MemSeedTree` to materialize atomically, or `null` if not found.
   */
  materialize?: (entryName: string) => Promise<NixPackageFiles | MemSeedTree | null>;
}

export interface LazyNixStoreVfs extends NinePVfs {
  rename(): Promise<never>;
  isWritablePath(): boolean;
  /** List of currently materialized `<hash>-<name>` entry names. */
  materializedEntries(): string[];
  /** Trigger materialization of a specific `<hash>-<name>` entry directly. */
  ensureMaterialized(entryName: string): Promise<boolean>;
}

function isFlatPackageFiles(val: NixPackageFiles | MemSeedTree): val is NixPackageFiles {
  for (const v of Object.values(val)) {
    if (v instanceof Uint8Array) return true;
    return false;
  }
  return true;
}

function insertEntryTree(tree: MemVfs, entryName: string, data: NixPackageFiles | MemSeedTree) {
  const seed: MemSeedTree = isFlatPackageFiles(data) ? buildTree(data) : data;
  const populate = (parentPath: string, obj: MemSeedTree) => {
    for (const [name, val] of Object.entries(obj)) {
      const path = `${parentPath}/${name}`;
      if (typeof val === "object" && !(val instanceof Uint8Array)) {
        tree._mkdirSync(path);
        populate(path, val);
      } else {
        const bytes = val instanceof Uint8Array ? val : enc.encode(String(val));
        tree._writeSync(path, { type: "file", bytes, mime: "application/octet-stream" });
      }
    }
  };
  tree._mkdirSync(`/${entryName}`);
  populate(`/${entryName}`, seed);
}

/**
 * Create a read-only 9P VFS rooted directly at `/nix/store` (the `nixstore`
 * mount target for codebutler/pc#2562) with on-demand lazy materialization and
 * concurrent-lookup coalescing.
 */
export function createLazyNixStore(opts: LazyNixStoreOptions = {}): LazyNixStoreVfs {
  const tree = new MemVfs();
  const present = new Set<string>();
  const inflight = new Map<string, Promise<boolean>>();

  if (opts.initialEntries) {
    for (const [entryName, data] of Object.entries(opts.initialEntries)) {
      if (!isNixStoreEntryName(entryName)) {
        throw new Error(`createLazyNixStore: invalid store entry name "${entryName}"`);
      }
      insertEntryTree(tree, entryName, data);
      present.add(entryName);
    }
  }

  function topEntryOf(path: string): string | null {
    const clean = String(path || "/").replace(/^\/+/, "");
    if (!clean) return null;
    const slash = clean.indexOf("/");
    const seg = slash === -1 ? clean : clean.slice(0, slash);
    return isNixStoreEntryName(seg) ? seg : null;
  }

  async function ensureMaterialized(entryName: string): Promise<boolean> {
    if (!isNixStoreEntryName(entryName)) return false;
    if (present.has(entryName)) return true;
    if (!opts.materialize) return false;

    const existing = inflight.get(entryName);
    if (existing) return existing;

    const task = (async () => {
      const result = await opts.materialize!(entryName);
      if (!result) return false;
      insertEntryTree(tree, entryName, result);
      present.add(entryName);
      return true;
    })();
    inflight.set(entryName, task);
    try {
      return await task;
    } finally {
      inflight.delete(entryName);
    }
  }

  async function maybeMaterializePath(path: string): Promise<void> {
    const entry = topEntryOf(path);
    if (entry && !present.has(entry)) {
      await ensureMaterialized(entry);
    }
  }

  return {
    async stat(path: string) {
      await maybeMaterializePath(path);
      return tree.stat(path);
    },
    async list(path: string) {
      await maybeMaterializePath(path);
      return tree.list(path);
    },
    async readBlob(path: string) {
      await maybeMaterializePath(path);
      return tree.readBlob(path);
    },
    async write() {
      throw erofs("write");
    },
    async mkdir() {
      throw erofs("mkdir");
    },
    async move() {
      throw erofs("move");
    },
    async rename() {
      throw erofs("rename");
    },
    async remove() {
      throw erofs("remove");
    },
    isWritablePath: () => false,
    materializedEntries: () => [...present].sort(),
    ensureMaterialized,
  };
}
