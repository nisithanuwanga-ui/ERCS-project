import { pool } from "./db.js";
import {
  hashPassword,
  normalizeEmail,
  validPassword,
  verifyPassword,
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
          finish(new Error("Password reset cancelled."));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
        } else if (character >= " " && value.length < 128) {
          value += character;
        }
      }
    };

    input.on("data", onData);
  });
}

try {
  const email = normalizeEmail(argument("--email"));
  if (
    !email ||
    process.argv.some(
      (value) => value === "--password" || value.startsWith("--password="),
    )
  ) {
    throw new Error(
      'Usage: npm run auth:reset-admin-password -- --email "admin@example.org"',
    );
  }

  const accountResult = await pool.query<{
    id: string;
    password_hash: string;
  }>(
    `SELECT id::text, password_hash FROM users
     WHERE email = $1 AND role = 'administrator' AND is_active = TRUE`,
    [email],
  );
  const account = accountResult.rows[0];
  if (!account) {
    throw new Error("No active administrator account with that email was found.");
  }

  const password = await readSecret("New administrator password: ");
  const confirmation = await readSecret("Confirm new password: ");
  if (password !== confirmation) throw new Error("Passwords do not match.");
  if (!validPassword(password)) {
    throw new Error(
      "Password must be 12-128 characters with uppercase, lowercase, and a number.",
    );
  }
  if (await verifyPassword(password, account.password_hash)) {
    throw new Error("Choose a password different from the current password.");
  }

  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(731992106)");
    const current = await client.query<{ id: string }>(
      `SELECT id::text FROM users
       WHERE id = $1 AND email = $2 AND role = 'administrator' AND is_active = TRUE
       FOR UPDATE`,
      [account.id, email],
    );
    if (current.rowCount !== 1) {
      throw new Error("The account is no longer an active administrator.");
    }

    await client.query(
      "UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1",
      [account.id, passwordHash],
    );
    await client.query("DELETE FROM ercs_auth_sessions WHERE user_id = $1", [
      account.id,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  console.log("Administrator password reset successfully. Existing sessions were revoked.");
} catch (error) {
  console.error(
    "Administrator password reset failed:",
    error instanceof Error ? error.message : "Unexpected error.",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
