/**
 * A disposable real-application child whose original-file reads fail with
 * EACCES for designated existing originals.
 *
 * The failure is injected through the store's own original-file adapter, the
 * interface `openStore` accepts, not by mocking a module or changing the
 * environment. The selected originals stay present as regular files; only
 * their read operation refuses, so an application that wrongly reads a foreign
 * original sees a real permission failure instead of a missing path.
 */
import { readFileSync as realReadFileSync } from "node:fs";
import { basename } from "node:path";
import {
  cliEnvironment,
  main,
  startApplication,
  type ApplicationDependencies,
  type CliEnvironment,
} from "../../src/index.ts";
import { startServer } from "../../src/server.ts";
import { openStore } from "../../src/store.ts";
import type { OriginalFileSystem } from "../../src/transcript-files.ts";

function parseArguments(args: readonly string[]): {
  denied: ReadonlySet<string>;
  rest: string[];
} {
  const denied = new Set<string>();
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--deny-original") {
      const value = args[index + 1];
      if (value === undefined || !/^[0-9a-f]{64}$/.test(value)) {
        throw new Error("--deny-original must be followed by a lowercase SHA-256 hash");
      }
      denied.add(value);
      index += 1;
    } else {
      rest.push(arg);
    }
  }
  return { denied, rest };
}

function fsError(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`simulated ${code}`);
  error.code = code;
  return error;
}

async function run(): Promise<void> {
  const { denied, rest } = parseArguments(process.argv.slice(2));
  const dependencies: ApplicationDependencies = {
    async open(directory) {
      const fs: Partial<OriginalFileSystem> = {
        readFileSync: (path) => {
          if (denied.has(basename(path))) throw fsError("EACCES");
          return new Uint8Array(realReadFileSync(path));
        },
      };
      return openStore(directory, { originalsFs: fs });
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
