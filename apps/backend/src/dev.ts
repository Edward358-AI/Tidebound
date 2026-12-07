import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadConfig } from "./config";
import { createBackendServer, type BackendServer } from "./server";

async function attachDevSimulator(
  server: BackendServer,
): Promise<(() => void | Promise<void>) | null> {
  if (process.env.NODE_ENV === "production" || process.env.VITEST) return null;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const entry = path.join(repoRoot, ".bart-sim", "attach.ts");
  if (!existsSync(entry)) return null;
  const spec = pathToFileURL(entry).href;
  const mod = (await import(spec)) as {
    attachDaySimulator?: (srv: BackendServer) => void | (() => void | Promise<void>);
  };
  return mod.attachDaySimulator?.(server) ?? null;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createBackendServer({
    config,
    enablePoller: true,
  });

  const detachSim = await attachDevSimulator(server);
  const boundPort = await server.start(config.port);
  console.log(`tidebound-backend listening on http://localhost:${boundPort}`);
  console.log(
    config.stateDir
      ? `State persistence enabled: ${config.stateDir}`
      : "State persistence disabled (in-memory only)",
  );

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down...`);
    await detachSim?.();
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

void main();
