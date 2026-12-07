import { readFile, readdir } from "node:fs/promises";
import { pool } from "./db.js";

try {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ercs_schema_migrations (
       name TEXT PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  );

  const directory = new URL("../sql/", import.meta.url);
  const migrations = (await readdir(directory))
    .filter((name) => /^\d+_[\w-]+\.sql$/.test(name))
    .sort();

  for (const name of migrations) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const applied = await client.query(
        "SELECT 1 FROM ercs_schema_migrations WHERE name = $1",
        [name],
      );
      if (applied.rowCount === 0) {
        const migration = await readFile(new URL(name, directory), "utf8");
        await client.query(migration);
        await client.query(
          "INSERT INTO ercs_schema_migrations (name) VALUES ($1)",
          [name],
        );
        console.log(`Applied database migration ${name}`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  console.log("Database migrations completed successfully");
} catch (error) {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
