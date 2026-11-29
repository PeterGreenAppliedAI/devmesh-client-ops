/**
 * Workspace ownership through a Linux abstract Unix-domain socket.
 *
 * The socket name is derived from the data folder's canonical path, so every
 * spelling of the same folder (including a symlink) contends for the same
 * kernel-held name. Binding the name is exclusive: the kernel grants it to one
 * holder and releases it when that holder closes the socket or its process
 * dies. No socket path exists in the filesystem, so ownership leaves nothing
 * to unlink or clean up.
 *
 * A `workspace.lock` entry from the previous file-lock contract is a startup
 * refusal only. Its presence blocks this version regardless of its contents,
 * and it is never read, changed or removed here.
 */
import { createServer, type Server } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { BusyStoreError, PersistenceError } from "./model.ts";

/** Fixed application prefix for the abstract socket name. */
export const WORKSPACE_SOCKET_PREFIX = "devmesh-client-ops-";

/** The old file-lock entry that blocks this version at startup. */
export const LEGACY_LOCK_FILE = "workspace.lock";

/** The subset of the file system used while acquiring ownership. */
export interface WorkspaceLockFileSystem {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options: { recursive: true }): void;
  realpathSync(path: string): string;
}

/** The socket operations owned by the lock, injectable for failure tests. */
export interface WorkspaceLockNetwork {
  createServer(): Server;
  listen(server: Server, address: string): Promise<void>;
  close(server: Server): Promise<void>;
}

/** Options accepted by `acquireWorkspaceLock`; only tests pass overrides. */
export interface WorkspaceLockOptions {
  fs?: Partial<WorkspaceLockFileSystem>;
  network?: Partial<WorkspaceLockNetwork>;
}

/** One held workspace ownership. */
export interface WorkspaceLock {
  /** The data folder's resolved real path. */
  readonly canonicalDirectory: string;
  /** The abstract socket address the kernel granted to this holder. */
  readonly address: string;
  /**
   * Release ownership by closing the held socket. The result is terminal: the
   * socket is closed at most once, and every later call returns this same
   * outcome without another close attempt.
   */
  close(): Promise<void>;
}

/** The abstract socket address for one canonical data folder. */
export function workspaceSocketAddress(canonicalDirectory: string): string {
  const digest = createHash("sha256").update(canonicalDirectory).digest("hex");
  return `\0${WORKSPACE_SOCKET_PREFIX}${digest}`;
}

function socketErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Keep the acquisition failure while attaching any cleanup failure to it. */
function withCleanup(cause: unknown, cleanup: unknown): unknown {
  if (cause instanceof Error) {
    try {
      (cause as Error & { cleanupCause?: unknown }).cleanupCause = cleanup;
    } catch {
      // The cause may not accept extra properties; it is still reported.
    }
  }
  return cause;
}

function listenOn(server: Server, address: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(address);
    } catch (error) {
      server.off("error", onError);
      server.off("listening", onListening);
      reject(error);
    }
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** The real socket implementation over `node:net`. */
export function defaultWorkspaceLockNetwork(): WorkspaceLockNetwork {
  return {
    createServer: () => createServer(),
    listen: (server, address) => listenOn(server, address),
    close: (server) => closeServer(server),
  };
}

class WorkspaceLockImpl implements WorkspaceLock {
  readonly canonicalDirectory: string;
  readonly address: string;
  private readonly network: WorkspaceLockNetwork;
  private readonly server: Server;
  private closeResult: Promise<void> | null = null;

  constructor(
    canonicalDirectory: string,
    address: string,
    network: WorkspaceLockNetwork,
    server: Server,
  ) {
    this.canonicalDirectory = canonicalDirectory;
    this.address = address;
    this.network = network;
    this.server = server;
  }

  close(): Promise<void> {
    if (this.closeResult !== null) return this.closeResult;
    this.closeResult = this.network.close(this.server).then(
      () => undefined,
      (cause: unknown) => {
        if (cause instanceof PersistenceError) throw cause;
        throw new PersistenceError("Failed to release store ownership", { cause });
      },
    );
    return this.closeResult;
  }
}

/**
 * Create the data directory, resolve its canonical path and bind the abstract
 * socket named from it. A held socket or a legacy `workspace.lock` entry is a
 * `BusyStoreError`; every other directory, path or bind failure is a
 * `PersistenceError`.
 */
export async function acquireWorkspaceLock(
  directory: string,
  options: WorkspaceLockOptions = {},
): Promise<WorkspaceLock> {
  const fs: WorkspaceLockFileSystem = {
    existsSync,
    mkdirSync: (path, options) => mkdirSync(path, options),
    realpathSync: (path) => realpathSync(path),
    ...options.fs,
  };
  const network: WorkspaceLockNetwork = {
    ...defaultWorkspaceLockNetwork(),
    ...options.network,
  };

  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (cause) {
    throw new PersistenceError("Failed to create the store directory", { cause });
  }

  let canonicalDirectory: string;
  try {
    const resolved = fs.realpathSync(directory);
    if (typeof resolved !== "string") {
      throw new PersistenceError("Failed to resolve the store directory");
    }
    canonicalDirectory = resolved;
  } catch (cause) {
    if (cause instanceof PersistenceError) throw cause;
    throw new PersistenceError("Failed to resolve the store directory", { cause });
  }

  // A legacy entry blocks startup by its presence alone. It is left exactly as
  // it is, whatever it contains.
  if (fs.existsSync(join(canonicalDirectory, LEGACY_LOCK_FILE))) {
    throw new BusyStoreError(
      "This workspace is already open: a legacy workspace.lock entry is present.",
    );
  }

  const address = workspaceSocketAddress(canonicalDirectory);
  const server = network.createServer();
  try {
    await network.listen(server, address);
  } catch (cause) {
    // A real failed bind leaves the name free, but an injected implementation
    // may report failure after binding. Release that socket once, never retry.
    let cleanupFailure: unknown;
    if (server.listening) {
      try {
        await network.close(server);
      } catch (cleanupCause) {
        cleanupFailure = cleanupCause;
      }
    }
    if (socketErrorCode(cause) === "EADDRINUSE" && !server.listening) {
      throw new BusyStoreError("This workspace is already open.");
    }
    if (cleanupFailure !== undefined) {
      throw new PersistenceError(
        "Failed to acquire store ownership and could not release it",
        { cause: withCleanup(cause, cleanupFailure) },
      );
    }
    throw new PersistenceError("Failed to acquire store ownership", { cause });
  }
  return new WorkspaceLockImpl(canonicalDirectory, address, network, server);
}
