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
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { BusyStoreError, PersistenceError } from "./model.ts";

/** Fixed application prefix for the abstract socket name. */
export const WORKSPACE_SOCKET_PREFIX = "devmesh-client-ops-";

/** The old file-lock entry that blocks this version at startup. */
export const LEGACY_LOCK_FILE = "workspace.lock";

/** The subset of the file system used while acquiring ownership. */
export interface WorkspaceLockFileSystem {
  existsSync(path: string): boolean;
  /** Inspect a directory entry without following it, so a dangling link counts. */
  lstatSync(path: string): void;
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

/**
 * An implementation-owned failure that retains both the operation failure and
 * the cleanup failure that followed it. The original failures are never
 * mutated, so a frozen error or a non-Error throw is preserved intact.
 */
class CombinedWorkspaceFailure extends Error {
  readonly operation: unknown;
  readonly cleanup: unknown;

  constructor(operation: unknown, cleanup: unknown) {
    super("Workspace ownership failed and its cleanup also failed");
    this.name = "CombinedWorkspaceFailure";
    this.operation = operation;
    this.cleanup = cleanup;
  }
}

/**
 * True when a legacy lock entry exists. Only ENOENT means absence; any other
 * inspection failure is a persistence failure, never a free folder.
 */
function legacyEntryExists(fs: WorkspaceLockFileSystem, path: string): boolean {
  try {
    fs.lstatSync(path);
    return true;
  } catch (cause) {
    if (socketErrorCode(cause) === "ENOENT") return false;
    throw new PersistenceError("Failed to inspect the legacy workspace.lock entry", { cause });
  }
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
    // Cache before invoking the adapter. A synchronous throw and a rejected
    // promise are classified alike, and no later call invokes the adapter again.
    const release = Promise.resolve().then(() => this.network.close(this.server));
    this.closeResult = release.then(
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
    lstatSync: (path) => lstatSync(path),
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
  // it is, whatever it contains, including a dangling symbolic link.
  if (legacyEntryExists(fs, join(canonicalDirectory, LEGACY_LOCK_FILE))) {
    throw new BusyStoreError(
      "This workspace is already open: a legacy workspace.lock entry is present.",
    );
  }

  const address = workspaceSocketAddress(canonicalDirectory);
  let server: Server;
  try {
    server = network.createServer();
  } catch (cause) {
    throw new PersistenceError("Failed to create the ownership socket", { cause });
  }
  try {
    await network.listen(server, address);
  } catch (cause) {
    // A real failed bind leaves the name free, but an injected implementation
    // may report failure after binding. Classify contention from the state
    // before cleanup, then release that socket once and never retry.
    const wasListening = server.listening;
    if (wasListening) {
      try {
        await network.close(server);
      } catch (cleanupCause) {
        // Construct the combined failure here, inside the catch, so even a
        // reasonless rejection is retained rather than mistaken for no failure.
        throw new PersistenceError(
          "Failed to acquire store ownership and could not release it",
          { cause: new CombinedWorkspaceFailure(cause, cleanupCause) },
        );
      }
    }
    if (socketErrorCode(cause) === "EADDRINUSE" && !wasListening) {
      throw new BusyStoreError("This workspace is already open.");
    }
    throw new PersistenceError("Failed to acquire store ownership", { cause });
  }
  return new WorkspaceLockImpl(canonicalDirectory, address, network, server);
}
