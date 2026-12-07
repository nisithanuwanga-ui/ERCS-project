import { pool } from "./db.js";
import {
  hashPassword,
  normalizeEmail,
  normalizeName,
  validPassword,
} from "./auth/security.js";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function readSecret(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    return Promise.reject(new Error("Run this command in an interactive terminal."));
  }

  return new Promise((resolve, reject) => {
    let value = "";
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();

    const finish = (error?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };

    const onData = (chunk: Buffer) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\u0003") {
          finish(new Error("Admin creation cancelled."));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
        } else if (character >= " ") {
          value += character;
        }
      }
    };

    input.on("data", onData);
  });
}

try {
  const email = normalizeEmail(argument("--email") ?? process.env.INITIAL_ADMIN_EMAIL);
  const name = normalizeName(argument("--name") ?? process.env.INITIAL_ADMIN_NAME);
  const organization = argument("--organization") ?? process.env.INITIAL_ADMIN_ORGANIZATION;
  const promoteExisting = process.argv.includes("--promote-existing");
  if (!email || (!promoteExisting && (!name || !organization?.trim()))) {
    throw new Error(
      'Usage: npm run auth:create-admin -- --email "admin@example.org" --name "ERCS Administrator" --organization "Organization name"; use --promote-existing to promote an active account when no administrator exists.',
    );
  }

  if (promoteExisting) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(731992103)");
      const admins = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM users WHERE role = 'administrator' AND is_active = TRUE",
      );
      if (Number(admins.rows[0].count) > 0) {
        throw new Error("An active administrator already exists.");
      }
      const promoted = await client.query<{ id: string }>(
        `UPDATE users SET role = 'administrator', updated_at = NOW()
         WHERE email = $1 AND is_active = TRUE
         RETURNING id::text`,
        [email],
      );
      if (promoted.rowCount === 0) {
        throw new Error("No active account with that email was found.");
      }
      await client.query("COMMIT");
      console.log(`Promoted an existing active account to administrator (ID ${promoted.rows[0].id}).`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } else {
  const password = process.env.INITIAL_ADMIN_PASSWORD ??
    (await readSecret("Initial administrator password: "));
  const confirmation = process.env.INITIAL_ADMIN_PASSWORD ??
    (await readSecret("Confirm password: "));
  if (password !== confirmation) throw new Error("Passwords do not match.");
  if (!validPassword(password)) {
    throw new Error("Password must be 12–128 characters with uppercase, lowercase, and a number.");
  }

  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(731992103)");
    const count = await client.query<{ total: string }>(
      "SELECT COUNT(*)::text AS total FROM users",
    );
    if (Number(count.rows[0].total) !== 0) {
      throw new Error("Accounts already exist. Use --promote-existing with an active account only if no administrator exists.");
    }
    const created = await client.query<{ id: string }>(
      `INSERT INTO users
         (full_name, organization_name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, 'administrator', TRUE)
       RETURNING id::text`,
      [name, organization!.trim(), email, passwordHash],
    );
    await client.query("COMMIT");
    console.log(`Created the initial administrator account (ID ${created.rows[0].id}).`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  }
} catch (error) {
  console.error("Administrator setup failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
