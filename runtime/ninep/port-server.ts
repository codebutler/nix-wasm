// port-server.ts — MessagePort adapter implementing NinePServer over the
// direct worker-to-worker 9P2000.L frame protocol (codebutler/pc#2562,
// matching pc's sdk/platform/ninep-port-protocol.ts).
//
// Lets bootLinux / bootNixSystem bind a virtio-9p channel (`linuxroot` or
// `nixstore`) straight to a transferred MessagePort owned by pc's
// `ninep-root-worker.ts` without re-implementing 9P parsing on the host thread:
// each T-message frame is transferred as an ArrayBuffer (`{ id, op: "frame",
// data }`) and the reply ArrayBuffer resolves back to the virtio-9p vring.

import type { NinePServer } from "./server.ts";

export type NinePPortCacheMode = "loose" | "none";

export interface NinePPortInfo {
  readonly cid: number;
  readonly msize: number;
  readonly mountTag: string;
  readonly aname: string;
  readonly cacheMode: NinePPortCacheMode;
  readonly readOnly: boolean;
}

export type NinePPortRequest =
  | { readonly id: number; readonly op: "frame"; readonly data: ArrayBuffer }
  | { readonly id: number; readonly op: "info" }
  | { readonly id: number; readonly op: "invalidate"; readonly path?: string }
  | { readonly id: number; readonly op: "close" };

export type NinePPortReply =
  | { readonly id: number; readonly op: "frame"; readonly ok: true; readonly data: ArrayBuffer }
  | ({ readonly id: number; readonly op: "info"; readonly ok: true } & NinePPortInfo)
  | { readonly id: number; readonly op: "invalidate" | "close"; readonly ok: true }
  | { readonly id: number; readonly ok: false; readonly error: string };

/** Minimal MessagePort surface (DOM MessagePort or compatible test double). */
export interface NinePMessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onmessageerror?: ((ev: unknown) => void) | null;
  start?(): void;
  close(): void;
}

export interface NinePPortServer extends NinePServer {
  info(): Promise<NinePPortInfo>;
  invalidate(path?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Wrap a MessagePort speaking pc's `NinePRootPortRequest`/`Reply` protocol as
 * a `NinePServer` suitable for `NinePVirtioDevice` (`linuxroot` / `nixstore`).
 */
export function createNinePPortServer(
  port: NinePMessagePortLike,
  opts: { msize?: number } = {},
): NinePPortServer {
  let msize = opts.msize ?? 500 * 1024;
  let nextId = 1;
  let closed = false;

  const pending = new Map<
    number,
    { resolve: (reply: NinePPortReply) => void; reject: (err: Error) => void }
  >();

  const failAll = (err: Error) => {
    for (const [, entry] of pending) {
      entry.reject(err);
    }
    pending.clear();
  };

  port.onmessage = (ev: { data: unknown }) => {
    const reply = ev.data as NinePPortReply | null | undefined;
    if (!reply || typeof reply !== "object" || typeof reply.id !== "number") return;
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    if (!reply.ok) {
      entry.reject(new Error(reply.error || "9P port request failed"));
      return;
    }
    if (reply.op === "info" && typeof reply.msize === "number") {
      msize = reply.msize;
    }
    entry.resolve(reply);
  };
  port.onmessageerror = () => {
    closed = true;
    failAll(new Error("9P port messageerror"));
    try {
      port.close();
    } catch {
      // Already closed.
    }
  };
  port.start?.();

  function send(req: NinePPortRequest, transfer?: Transferable[]): Promise<NinePPortReply> {
    if (closed) {
      return Promise.reject(new Error("9P port server is closed"));
    }
    return new Promise<NinePPortReply>((resolve, reject) => {
      pending.set(req.id, { resolve, reject });
      try {
        if (transfer && transfer.length > 0) {
          port.postMessage(req, transfer);
        } else {
          port.postMessage(req);
        }
      } catch (err) {
        pending.delete(req.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  return {
    async handle(reqBytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
      const id = nextId++;
      // Copy into a dedicated standalone ArrayBuffer so transferring never
      // detaches a caller's shared/pooled buffer (e.g. WebAssembly.Memory).
      const copy = new Uint8Array(reqBytes.byteLength);
      copy.set(reqBytes);
      const reply = await send({ id, op: "frame", data: copy.buffer }, [copy.buffer]);
      if (!reply.ok || reply.op !== "frame") {
        throw new Error("9P port server: unexpected reply for frame");
      }
      return new Uint8Array(reply.data);
    },

    async info(): Promise<NinePPortInfo> {
      const id = nextId++;
      const reply = await send({ id, op: "info" });
      if (!reply.ok || reply.op !== "info") {
        throw new Error("9P port server: unexpected reply for info");
      }
      return {
        cid: reply.cid,
        msize: reply.msize,
        mountTag: reply.mountTag,
        aname: reply.aname,
        cacheMode: reply.cacheMode,
        readOnly: reply.readOnly,
      };
    },

    async invalidate(path?: string): Promise<void> {
      const id = nextId++;
      await send(path !== undefined ? { id, op: "invalidate", path } : { id, op: "invalidate" });
    },

    async close(): Promise<void> {
      if (closed) return;
      const id = nextId++;
      try {
        await send({ id, op: "close" });
      } catch {
        // Peer may already be terminated.
      }
      closed = true;
      port.onmessage = null;
      port.onmessageerror = null;
      failAll(new Error("9P port server closed"));
      try {
        port.close();
      } catch {
        // Already closed.
      }
    },

    get msize(): number {
      return msize;
    },

    stats() {
      return { fids: 0, qids: 0, conns: closed ? 0 : 1 };
    },
  };
}
