/**
 * A disposable real-application child for the system-level DOCX tests.
 *
 * The harness starts the application's own source entry (`src/index.ts`) in a
 * child Node process using the same TypeScript support as the repository's
 * test runner, over a fresh temporary directory. A caller may seed that
 * directory before the child opens it. The harness waits for the child's own
 * listening announcement and a successful HTTP `/health` probe within one
 * deadline, fails on an early child exit or a readiness timeout, and exposes
 * the directory, PID, ready origin, Linux peak-RSS bytes and the child's actual
 * exit status or signal. Stopping is graceful (SIGTERM); a disposable run may
 * instead be SIGKILLed. Cleanup reaps a still-running child and removes the
 * directory, so a failed assertion cannot leave a child or workspace behind.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(HERE, "..", "..");
const READY_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 5_000;

/** The child's actual termination: an exit code, or null with a signal. */
export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** One running disposable application child. */
export interface DocxTestServer {
  /** The temporary workspace directory the child owns. */
  readonly directory: string;
  /** The child process id. */
  readonly pid: number;
  /** The local origin once `/health` answered. */
  readonly origin: string;
  /** The child's Linux RSS high-water mark (VmHWM) in bytes. */
  memoryBytes(): number;
  /** The child's actual exit status or signal, or null while it is running. */
  exitInfo(): ChildExit | null;
  /** Ask for a graceful stop and wait for the child, returning its exit information. */
  stop(): Promise<ChildExit>;
  /** Forcefully terminate the child and wait for it, returning its exit information. */
  kill(): Promise<ChildExit>;
  /** Reap a still-running child and remove the temporary directory. */
  cleanup(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * Ports handed to children in this process. Keeping them distinct prevents a
 * freshly released ephemeral port from being handed to two contenders.
 */
const assignedPorts = new Set<number>();

/** Reserve one loopback port, then release it for the child to bind. */
function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error !== undefined) rejectPort(error);
        else resolvePort(port);
      });
    });
  });
}

/** Reserve a port that no other child in this process has used. */
async function uniqueFreePort(): Promise<number> {
  for (;;) {
    const port = await freePort();
    if (assignedPorts.has(port)) continue;
    assignedPorts.add(port);
    return port;
  }
}

/** The child's own complete announcement line for the selected port, or null. */
function announcedOrigin(stdout: string, port: number): string | null {
  const announcement = new RegExp(`^Listening on http:\\/\\/127\\.0\\.0\\.1:${port}\\r?\\n`, "m");
  return announcement.test(stdout) ? `http://127.0.0.1:${port}` : null;
}

/**
 * True when one GET /health reaches the child and answers 200 before the
 * deadline. The request is destroyed at the deadline or when the child exits,
 * so a response that keeps trickling cannot hold startup past its deadline.
 */
function healthReady(origin: string, deadline: number, exit: AbortSignal): Promise<boolean> {
  return new Promise((resolveHealth) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || exit.aborted) {
      resolveHealth(false);
      return;
    }
    const target = new URL("/health", origin);
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let req: ReturnType<typeof request> | null = null;
    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      exit.removeEventListener("abort", onExit);
      resolveHealth(ready && Date.now() <= deadline);
    };
    const onExit = (): void => {
      req?.destroy();
      finish(false);
    };
    exit.addEventListener("abort", onExit, { once: true });
    timer = setTimeout(onExit, remaining);
    req = request(
      {
        host: target.hostname,
        port: Number(target.port),
        path: target.pathname,
        method: "GET",
        headers: { host: target.host, "content-length": "0" },
        signal: exit,
      },
      (res) => {
        res.resume();
        res.on("end", () => finish(res.statusCode === 200));
        res.on("error", () => finish(false));
      },
    );
    req.on("error", () => finish(false));
    req.end();
  });
}

/**
 * Start one disposable application child. `seed` runs, with no child running
 * yet, against the created directory so a test can create its own synthetic
 * meetings. Readiness means the child announced its listening origin and its
 * loopback `/health` route answered before one shared deadline.
 */
export async function startDocxServer(
  seed?: (directory: string) => void | Promise<void>,
): Promise<DocxTestServer> {
  const directory = mkdtempSync(join(tmpdir(), "docx-system-"));
  let child: ChildProcess | null = null;
  let spawnError: Error | null = null;
  let exitInfo: ChildExit | null = null;
  let exitPromise: Promise<ChildExit> | null = null;

  function exitWithin(ms: number): Promise<ChildExit> {
    if (exitInfo !== null) return Promise.resolve(exitInfo);
    if (exitPromise === null) {
      return Promise.reject(new Error("the application child was not started"));
    }
    return new Promise<ChildExit>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        rejectExit(new Error(`the application child ${child?.pid ?? "unknown"} did not exit within ${ms} ms`));
      }, ms);
      exitPromise!.then((info) => {
        clearTimeout(timer);
        resolveExit(info);
      });
    });
  }

  /** Terminate and reap the child; cleanup and startup failure share this path. */
  async function terminate(signal: NodeJS.Signals): Promise<ChildExit> {
    if (exitInfo !== null) return exitInfo;
    if (spawnError !== null) throw spawnError;
    if (child === null) throw new Error("the application child was not started");
    try {
      child.kill(signal);
    } catch {
      // The child may already have exited between the check and the signal.
    }
    return exitWithin(EXIT_TIMEOUT_MS);
  }

  try {
    await seed?.(directory);
    const port = await uniqueFreePort();
    const launchedAt = performance.now();
    const application = spawn(
      process.execPath,
      ["--experimental-strip-types", join(REPOSITORY, "src", "index.ts"), "--port", String(port), "--data-dir", directory],
      { cwd: REPOSITORY, stdio: ["ignore", "pipe", "pipe"] },
    );
    child = application;
    let stdout = "";
    let stderr = "";
    application.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    application.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    application.on("error", (error) => {
      spawnError = error;
    });
    const exitSignal = new AbortController();
    exitPromise = new Promise<ChildExit>((resolveExit) => {
      application.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        exitSignal.abort();
        resolveExit(exitInfo);
      });
    });

    // One deadline covers both the child's own listening announcement and the
    // first successful HTTP probe, while every pass also observes an early exit.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let origin: string | null = null;
    let ready = false;
    while (Date.now() < deadline) {
      if (spawnError !== null) {
        const failure = spawnError as Error;
        throw new Error(`the application child could not be started: ${failure.message}`);
      }
      if (exitInfo !== null) {
        throw new Error(`the application child exited before readiness: ${JSON.stringify(exitInfo)}\n${stderr}`);
      }
      if (origin === null) origin = announcedOrigin(stdout, port);
      if (origin !== null && (await healthReady(origin, deadline, exitSignal.signal))) {
        ready = true;
        break;
      }
      await delay(25);
    }
    if (spawnError !== null) {
      const failure = spawnError as Error;
      throw new Error(`the application child could not be started: ${failure.message}`);
    }
    if (exitInfo !== null) {
      throw new Error(`the application child exited before readiness: ${JSON.stringify(exitInfo)}\n${stderr}`);
    }
    if (!ready || origin === null) {
      throw new Error(
        `the application child did not announce readiness and answer /health within ${READY_TIMEOUT_MS} ms\n${stdout}${stderr}`,
      );
    }

    let cleaned = false;
    return {
      directory,
      pid: application.pid ?? 0,
      origin,
      memoryBytes(): number {
        const status = readFileSync(`/proc/${application.pid}/status`, "utf8");
        const match = /^VmHWM:\s+(\d+)\s+kB$/m.exec(status);
        if (match === null) throw new Error(`the application child ${application.pid} reports no VmHWM`);
        return Number(match[1]) * 1024;
      },
      exitInfo(): ChildExit | null {
        return exitInfo;
      },
      async stop(): Promise<ChildExit> {
        if (exitInfo !== null) return exitInfo;
        application.kill("SIGTERM");
        return exitWithin(EXIT_TIMEOUT_MS);
      },
      async kill(): Promise<ChildExit> {
        if (exitInfo !== null) return exitInfo;
        application.kill("SIGKILL");
        return exitWithin(EXIT_TIMEOUT_MS);
      },
      async cleanup(): Promise<void> {
        if (cleaned) return;
        try {
          if (exitInfo === null) await terminate("SIGKILL");
          rmSync(directory, { recursive: true, force: true });
          cleaned = true;
        } catch (error) {
          throw new Error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    };
  } catch (error) {
    try {
      // A failed startup must not leave a live child behind. Remove the
      // directory only after the child, if there is one, has been reaped.
      if (child !== null && spawnError === null) await terminate("SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new Error(
        `the application child start failed (${error instanceof Error ? error.message : String(error)}); cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw error;
  }
}

/** True when a path exists, for tests that snapshot an originals directory. */
export function pathExists(path: string): boolean {
  return existsSync(path);
}

// ---------------------------------------------------------------------------
// Generic real-application children
// ---------------------------------------------------------------------------

/** Options for one child server started in a caller-owned directory. */
export interface ChildServerOptions {
  /** The directory the child serves; the caller owns its removal. */
  readonly directory: string;
  /** The application entry to run; defaults to the real `src/index.ts`. */
  readonly entry?: string;
  /** Extra arguments before the standard `--port` and `--data-dir` arguments. */
  readonly args?: readonly string[];
  /** Seed the directory before the child starts. */
  readonly seed?: (directory: string) => void | Promise<void>;
}

/**
 * One running child server. It is spawned immediately; readiness and exit are
 * observed independently so a test can start contenders and let one win.
 */
export interface ChildServer {
  readonly directory: string;
  readonly pid: number;
  readonly port: number;
  /** The announced origin once the child printed it, else null. */
  origin(): string | null;
  stdout(): string;
  stderr(): string;
  memoryBytes(): number;
  exitInfo(): ChildExit | null;
  /**
   * Milliseconds from spawning this child to the first successful `/health`
   * response, or null before that response. The interval excludes port
   * reservation and seeding, which happen before the process exists.
   */
  startupMs(): number | null;
  /** Wait for the listening announcement and a successful `/health` probe. */
  waitReady(timeoutMs?: number): Promise<string>;
  /** Wait for the child to exit, returning its actual status or signal. */
  waitExit(timeoutMs?: number): Promise<ChildExit>;
  stop(): Promise<ChildExit>;
  kill(): Promise<ChildExit>;
  /** Reap a still-running child; the caller removes the directory. */
  cleanup(): Promise<void>;
}

/**
 * Start one real-application child over a caller-owned directory. Readiness is
 * not awaited here, so two contenders can be started before either outcome is
 * inspected. The child's stdout and stderr are kept whole for assertions.
 */
export async function startChildServer(options: ChildServerOptions): Promise<ChildServer> {
  const directory = options.directory;
  await options.seed?.(directory);
  const port = await uniqueFreePort();
  const entry = options.entry ?? join(REPOSITORY, "src", "index.ts");
  const extra = options.args ?? [];
  const launchedAt = performance.now();
  const application = spawn(
    process.execPath,
    ["--experimental-strip-types", entry, ...extra, "--port", String(port), "--data-dir", directory],
    { cwd: REPOSITORY, stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  let spawnError: Error | null = null;
  let exitInfo: ChildExit | null = null;
  let readyAt: number | null = null;
  application.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  application.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  application.on("error", (error) => {
    spawnError = error;
  });
  // A piped child can exit while its final output is still buffered. Readiness
  // and exit checks that inspect the captured output wait for both pipes to
  // close, not merely for the process to exit.
  let remainingOutputs = 0;
  const outputClosed = new Promise<void>((resolveOutput) => {
    const closeOne = (): void => {
      remainingOutputs -= 1;
      if (remainingOutputs === 0) resolveOutput();
    };
    if (application.stdout !== null) {
      remainingOutputs += 1;
      application.stdout.once("close", closeOne);
    }
    if (application.stderr !== null) {
      remainingOutputs += 1;
      application.stderr.once("close", closeOne);
    }
    if (remainingOutputs === 0) resolveOutput();
  });
  const exitSignal = new AbortController();
  const exitPromise = new Promise<ChildExit>((resolveExit) => {
    application.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      exitSignal.abort();
      resolveExit(exitInfo);
    });
  });

  function exitWithin(ms: number): Promise<ChildExit> {
    if (exitInfo !== null) return Promise.resolve(exitInfo);
    if (spawnError !== null) return Promise.reject(spawnError);
    return new Promise<ChildExit>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        rejectExit(new Error(`the application child ${application.pid ?? "unknown"} did not exit within ${ms} ms`));
      }, ms);
      exitPromise.then((info) => {
        clearTimeout(timer);
        resolveExit(info);
      });
    });
  }

  async function terminate(signal: NodeJS.Signals): Promise<ChildExit> {
    if (exitInfo !== null) return exitInfo;
    if (spawnError !== null) throw spawnError;
    try {
      application.kill(signal);
    } catch {
      // The child may already have exited between the check and the signal.
    }
    return exitWithin(EXIT_TIMEOUT_MS);
  }

  let cleaned = false;
  return {
    directory,
    pid: application.pid ?? 0,
    port,
    origin(): string | null {
      return announcedOrigin(stdout, port);
    },
    stdout(): string {
      return stdout;
    },
    stderr(): string {
      return stderr;
    },
    memoryBytes(): number {
      const status = readFileSync(`/proc/${application.pid}/status`, "utf8");
      const match = /^VmHWM:\s+(\d+)\s+kB$/m.exec(status);
      if (match === null) throw new Error(`the application child ${application.pid} reports no VmHWM`);
      return Number(match[1]) * 1024;
    },
    exitInfo(): ChildExit | null {
      return exitInfo;
    },
    startupMs(): number | null {
      return readyAt === null ? null : readyAt - launchedAt;
    },
    async waitReady(timeoutMs: number = READY_TIMEOUT_MS): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (spawnError !== null) {
          const failure = spawnError as Error;
          throw new Error(`the application child could not be started: ${failure.message}`);
        }
        if (exitInfo !== null) {
          throw new Error(`the application child exited before readiness: ${JSON.stringify(exitInfo)}\n${stderr}`);
        }
        const origin = announcedOrigin(stdout, port);
        if (origin !== null && (await healthReady(origin, deadline, exitSignal.signal))) {
          if (readyAt === null) readyAt = performance.now();
          return origin;
        }
        await delay(25);
      }
      throw new Error(
        `the application child did not announce readiness and answer /health within ${timeoutMs} ms\n${stdout}${stderr}`,
      );
    },
    async waitExit(timeoutMs: number = EXIT_TIMEOUT_MS): Promise<ChildExit> {
      const info = await exitWithin(timeoutMs);
      let timer: NodeJS.Timeout | null = null;
      try {
        await Promise.race([
          outputClosed,
          new Promise<never>((_resolveOutput, rejectOutput) => {
            timer = setTimeout(
              () => rejectOutput(new Error(
                `the application child ${application.pid ?? "unknown"} left its output streams open for ${timeoutMs} ms`,
              )),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      return info;
    },
    stop(): Promise<ChildExit> {
      return terminate("SIGTERM");
    },
    kill(): Promise<ChildExit> {
      return terminate("SIGKILL");
    },
    async cleanup(): Promise<void> {
      if (cleaned) return;
      try {
        if (exitInfo === null) await terminate("SIGKILL");
        cleaned = true;
      } catch (error) {
        throw new Error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
