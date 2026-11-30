/**
 * A disposable real-application child whose save path can be paused at the
 * workspace rename, so a system test can SIGKILL it immediately before or
 * after the committed file is replaced.
 *
 * The pause is injected through the store's file-system option: the child wraps
 * only `renameSync`, performs the real rename for a normal save, and blocks
 * around the second workspace rename according to `--pause`. The marker line
 * `PAUSED` is written to stdout so the parent can synchronise the kill with the
 * real rename rather than with an arbitrary delay.
 */
import { renameSync as realRenameSync } from "node:fs";
import { cliEnvironment, main, startApplication, type ApplicationDependencies, type CliEnvironment } from "../../src/index.ts";
import { startServer } from "../../src/server.ts";
import { openStore, type FileSystem } from "../../src/store.ts";

type PausePoint = "before" | "after";
type Fault = "mkdir" | "realpath" | "bind";

function parseArguments(args: readonly string[]): {
  pause: PausePoint | null;
  fault: Fault | null;
  rest: string[];
} {
  const rest: string[] = [];
  let pause: PausePoint | null = null;
  let fault: Fault | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--pause") {
      const value = args[index + 1];
      if (value !== "before" && value !== "after") {
        throw new Error("--pause must be followed by before or after");
      }
      pause = value;
      index += 1;
    } else if (arg === "--fault") {
      const value = args[index + 1];
      if (value !== "mkdir" && value !== "realpath" && value !== "bind") {
        throw new Error("--fault must be followed by mkdir, realpath or bind");
      }
      fault = value;
      index += 1;
    } else {
      rest.push(arg);
    }
  }
  return { pause, fault, rest };
}

/**
 * Block the save's thread until the parent kills it. An expired pause is an
 * explicit failure, never a quiet success that would let the test continue.
 */
function pause(): void {
  process.stdout.write("PAUSED\n");
  const wait = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  if (wait === "timed-out") {
    throw new Error("the save pause expired before the test killed the child");
  }
}

function fsError(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`simulated ${code}`);
  error.code = code;
  return error;
}

async function run(): Promise<void> {
  const { pause: pauseAt, fault, rest } = parseArguments(process.argv.slice(2));
  let renames = 0;
  const dependencies: ApplicationDependencies = {
    async open(directory) {
      const fs: Partial<FileSystem> = {
        renameSync: (oldPath, newPath) => {
          if (newPath.endsWith("workspace.json")) {
            renames += 1;
            if (renames === 2 && pauseAt === "before") {
              pause();
              return;
            }
            realRenameSync(oldPath, newPath);
            if (renames === 2 && pauseAt === "after") pause();
            return;
          }
          realRenameSync(oldPath, newPath);
        },
      };
      if (fault === "mkdir") {
        fs.mkdirSync = () => {
          throw fsError("EIO");
        };
      } else if (fault === "realpath") {
        fs.realpathSync = () => {
          throw fsError("EIO");
        };
      }
      const lock = fault === "bind"
        ? {
            network: {
              listen: async () => {
                throw fsError("EIO");
              },
            },
          }
        : undefined;
      return openStore(directory, lock === undefined ? { fs } : { fs, lock });
    },
    start: (options) => startServer(options),
  };
  const environment: CliEnvironment = {
    ...cliEnvironment(rest),
    start: (options) => startApplication(options, dependencies),
  };
  await main(environment);
}

await run();
