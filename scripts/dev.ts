import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { config as loadEnvironment } from "dotenv";
import pg from "pg";

const require = createRequire(import.meta.url);
const tsx = require.resolve("tsx/cli");
const children = new Set<ChildProcess>();
let stopping = false;
let stopDatabase: (() => Promise<void>) | undefined;

function child(args: string[]) {
  const processChild = spawn(process.execPath, args, {
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  children.add(processChild);
  processChild.once("error", () => {
    console.error("A development process could not be started.");
    void stop(1);
  });
  processChild.once("exit", (code) => {
    children.delete(processChild);
    if (!stopping) void stop(code ?? 1);
  });
  return processChild;
}

async function terminate(processChild: ChildProcess) {
  if (!processChild.pid || processChild.exitCode !== null) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn(
        "taskkill",
        ["/PID", String(processChild.pid), "/T", "/F"],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      killer.once("error", () => {
        processChild.kill();
        resolve();
      });
      killer.once("exit", () => resolve());
    });
  } else {
    try {
      process.kill(-processChild.pid, "SIGTERM");
    } catch {
      return;
    }
    await Promise.race([
      new Promise<void>((resolve) =>
        processChild.once("exit", () => resolve()),
      ),
      delay(5000).then(() => {
        try {
          process.kill(-processChild.pid!, "SIGKILL");
        } catch {
          /* already stopped */
        }
      }),
    ]);
  }
}

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  await Promise.all([...children].map(terminate));
  if (stopDatabase) await stopDatabase();
  process.exitCode = code;
}

process.once("SIGINT", () => void stop(0));
process.once("SIGTERM", () => void stop(0));

async function databaseReady(connectionString: string) {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch (error) {
    const refused =
      (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ||
      (error instanceof AggregateError &&
        error.errors.some((item) => item?.code === "ECONNREFUSED"));
    if (refused) return false;
    throw new Error(
      "The configured database is unavailable. Check PostgreSQL and the private .env connection settings.",
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function run(script: string) {
  if (stopping) throw new Error("Startup cancelled.");
  await new Promise<void>((resolve, reject) => {
    const processChild = spawn(process.execPath, [tsx, script], {
      stdio: "inherit",
      env: process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    children.add(processChild);
    processChild.once("error", () =>
      reject(new Error("Development setup could not start.")),
    );
    processChild.once("exit", (code) => {
      children.delete(processChild);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            "Development database setup failed. Review the preceding error.",
          ),
        );
    });
  });
}

try {
  loadEnvironment({ quiet: true });
  if (process.env.NODE_ENV && process.env.NODE_ENV !== "development")
    throw new Error(
      "dev:full is for development only. Use the production deployment commands.",
    );
  process.env.NODE_ENV = "development";
  if (!process.env.DATABASE_URL && !existsSync(".env")) {
    const { startLocalDatabase } = await import("./local-database.js");
    stopDatabase = await startLocalDatabase();
    loadEnvironment({ quiet: true });
  }
  if (!process.env.DATABASE_URL)
    throw new Error(
      "Set DATABASE_URL in .env before starting the application.",
    );
  let address: URL;
  try {
    address = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error(
      "DATABASE_URL is invalid. Check your private .env configuration.",
    );
  }
  const local =
    ["postgres:", "postgresql:"].includes(address.protocol) &&
    ["127.0.0.1", "localhost", "[::1]"].includes(address.hostname) &&
    address.port === "55432" &&
    address.pathname === "/ercs" &&
    address.username === "ercs" &&
    !address.search &&
    !address.hash;
  if (!(await databaseReady(process.env.DATABASE_URL))) {
    if (!local)
      throw new Error(
        "The configured database is unavailable. Start PostgreSQL or correct DATABASE_URL in .env.",
      );
    if (!stopDatabase) {
      const { startLocalDatabase } = await import("./local-database.js");
      stopDatabase = await startLocalDatabase();
    }
    if (!(await databaseReady(process.env.DATABASE_URL)))
      throw new Error(
        "The local database could not be reached. Check the stored local database configuration.",
      );
  }
  if (local) {
    await run("backend/src/migrate.ts");
    // The provisioning helper accepts the canonical local hostname only.
    const original = process.env.DATABASE_URL;
    address.hostname = "127.0.0.1";
    process.env.DATABASE_URL = address.href;
    try {
      await run("scripts/provision-development.ts");
    } finally {
      process.env.DATABASE_URL = original;
    }
  }
  if (!stopping) {
    child([tsx, "watch", "backend/src/server.ts"]);
    child([
      resolve(dirname(require.resolve("vite/package.json")), "bin/vite.js"),
    ]);
    console.log("Development services started. Open http://127.0.0.1:5173/.");
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Development startup failed.",
  );
  await stop(1);
}
