import { Router, type NextFunction, type Request, type Response } from "express";
import type { PoolClient } from "pg";
import { pool } from "../db.js";
import {
  hashPassword,
  hashRateLimitIdentifier,
  hashToken,
  newToken,
  normalizeEmail,
  normalizeName,
  roles,
  type Role,
  validPassword,
  verifyPassword,
} from "./security.js";

const sessionCookie = "ercs_session";
const preauthCookie = "ercs_preauth";
const sessionHours = 8;
const rememberDays = 7;
const csrfHours = 2;
const rateWindow = "15 minutes";
const rateWindowSeconds = 15 * 60;
let loginRequestCount = 0;

interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
}

interface AuthSession {
  sessionId: string;
  user: PublicUser;
  organizationName: string;
}

interface SessionRow {
  session_id: string;
  id: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  organization_name: string;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  password_hash: string;
}

function apiRole(value: unknown): Role {
  if (value === "responder") return "field_officer";
  return roles.includes(value as Role) ? (value as Role) : "viewer";
}

function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): void {
  if (retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
  }
  res.status(status).json({
    success: false,
    error: {
      code,
      message,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    },
    message,
  });
}

function readCookie(req: Request, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const item = part.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length);
  }
  return undefined;
}

function cookieOptions(maxAge?: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/api",
    ...(maxAge === undefined ? {} : { maxAge }),
  };
}

function clearCookie(res: Response, name: string): void {
  res.clearCookie(name, cookieOptions());
}

async function findSession(req: Request, res: Response): Promise<AuthSession | null> {
  const token = readCookie(req, sessionCookie);
  if (!token) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    clearCookie(res, sessionCookie);
    return null;
  }

  const result = await pool.query<SessionRow>(
    `SELECT s.id::text AS session_id, u.id::text, u.full_name AS name,
            u.email, u.role, u.is_active AS active, u.organization_name
     FROM ercs_auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()
       AND u.is_active = TRUE`,
    [hashToken(token)],
  );
  const row = result.rows[0];
  if (!row) {
    clearCookie(res, sessionCookie);
    return null;
  }

  return {
    sessionId: row.session_id,
    user: {
      id: row.id,
      name: row.name,
      email: row.email,
      role: apiRole(row.role),
      active: row.active,
    },
    organizationName: row.organization_name,
  };
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const session = await findSession(req, res);
  if (!session) {
    sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue");
    return;
  }
  res.locals.auth = session;
  next();
}

export function requireRole(...allowed: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = res.locals.auth as AuthSession | undefined;
    if (!session) {
      sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue");
      return;
    }
    if (!allowed.includes(session.user.role)) {
      sendError(res, 403, "FORBIDDEN", "Your account cannot perform this action");
      return;
    }
    next();
  };
}

export async function requireCsrf(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = req.get("X-CSRF-Token");
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    sendError(res, 403, "CSRF", "Security token is missing or invalid");
    return;
  }

  const session =
    (res.locals.auth as AuthSession | undefined) ?? (await findSession(req, res));
  if (session) res.locals.auth = session;
  const tokenHash = hashToken(token);
  const preauth = session ? undefined : readCookie(req, preauthCookie);
  const result = session
    ? await pool.query(
        `SELECT 1 FROM ercs_auth_csrf_tokens
         WHERE token_hash = $1 AND session_id = $2 AND expires_at > NOW()`,
        [tokenHash, session.sessionId],
      )
    : await pool.query(
        `SELECT 1 FROM ercs_auth_csrf_tokens
         WHERE token_hash = $1 AND preauth_hash = $2
           AND session_id IS NULL AND expires_at > NOW()`,
        [tokenHash, preauth ? hashToken(preauth) : ""],
      );

  if (result.rowCount === 0) {
    sendError(res, 403, "CSRF", "Security token is missing or invalid");
    return;
  }
  next();
}

export async function csrfForMutation(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    next();
    return;
  }
  await requireCsrf(req, res, next);
}

function validBody(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeUser(row: {
  id: unknown;
  name: unknown;
  email: unknown;
  role: unknown;
  active: unknown;
}): PublicUser {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    role: apiRole(row.role),
    active: Boolean(row.active),
  };
}

async function reserveLoginBucket(
  identifier: string,
  limit: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const result = await pool.query<{
    attempts: number;
    retry_after_seconds: number;
  }>(
    `INSERT INTO ercs_auth_login_buckets (bucket_hash, window_started_at, attempts)
     VALUES ($1, NOW(), 1)
     ON CONFLICT (bucket_hash) DO UPDATE SET
       attempts = CASE
         WHEN ercs_auth_login_buckets.window_started_at <= NOW() - $2::interval THEN 1
         ELSE ercs_auth_login_buckets.attempts + 1
       END,
       window_started_at = CASE
         WHEN ercs_auth_login_buckets.window_started_at <= NOW() - $2::interval THEN NOW()
         ELSE ercs_auth_login_buckets.window_started_at
       END
     RETURNING attempts,
       GREATEST(
         1,
         CEIL(EXTRACT(EPOCH FROM
           (window_started_at + $2::interval - NOW())))::int
       ) AS retry_after_seconds`,
    [identifier, rateWindow],
  );
  const row = result.rows[0];
  return {
    allowed: row.attempts <= limit,
    retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || rateWindowSeconds),
  };
}

function rateLimitResponse(res: Response, seconds: number): void {
  sendError(res, 429, "RATE_LIMIT", "Too many sign-in attempts. Try again later.", seconds);
}

function uuidId(value: string | string[] | undefined): string | undefined {
  const id = Array.isArray(value) ? value[0] : value;
  return id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
    ? id
    : undefined;
}

async function rollback(client: PoolClient): Promise<void> {
  await client.query("ROLLBACK");
}

export const authRouter = Router();

authRouter.get("/csrf", async (req, res) => {
  const csrfLimit = await reserveLoginBucket(
    hashRateLimitIdentifier("csrf-ip", req.ip || req.socket.remoteAddress || "unknown"),
    100,
  );
  if (!csrfLimit.allowed) {
    rateLimitResponse(res, csrfLimit.retryAfterSeconds);
    return;
  }

  const session = await findSession(req, res);
  const token = newToken();
  const expiresAt = new Date(Date.now() + csrfHours * 60 * 60 * 1000);
  await pool.query("DELETE FROM ercs_auth_csrf_tokens WHERE expires_at <= NOW()");

  if (session) {
    await pool.query(
      `INSERT INTO ercs_auth_csrf_tokens (token_hash, session_id, expires_at)
       VALUES ($1, $2, $3)`,
      [hashToken(token), session.sessionId, expiresAt],
    );
  } else {
    let preauth = readCookie(req, preauthCookie);
    if (!preauth || !/^[A-Za-z0-9_-]{43}$/.test(preauth)) {
      preauth = newToken();
    }
    res.cookie(preauthCookie, preauth, cookieOptions(csrfHours * 60 * 60 * 1000));
    await pool.query(
      `INSERT INTO ercs_auth_csrf_tokens (token_hash, preauth_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [hashToken(token), hashToken(preauth), expiresAt],
    );
  }

  res.status(200).json({ data: { token } });
});

authRouter.get("/me", requireAuth, (req, res) => {
  const session = res.locals.auth as AuthSession;
  res.status(200).json({ data: session.user });
});

authRouter.post("/login", requireCsrf, async (req, res) => {
  loginRequestCount += 1;
  if (loginRequestCount % 100 === 0) {
    await Promise.all([
      pool.query("DELETE FROM ercs_auth_login_buckets WHERE window_started_at < NOW() - INTERVAL '1 day'"),
      pool.query("DELETE FROM ercs_auth_sessions WHERE expires_at <= NOW()"),
      pool.query(
        `DELETE FROM ercs_auth_invitations
         WHERE (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '90 days')
            OR (used_at IS NULL AND expires_at < NOW() - INTERVAL '30 days')`,
      ),
    ]);
  }

  const body = req.body;
  const email = validBody(body) ? normalizeEmail(body.email) : undefined;
  const password = validBody(body) ? body.password : undefined;
  const remember = validBody(body) ? body.remember ?? false : false;
  if (!email || typeof password !== "string" || password.length < 1 || password.length > 128 || typeof remember !== "boolean") {
    sendError(res, 400, "VALIDATION_ERROR", "Enter a valid email address and password");
    return;
  }

  const accountBucket = hashRateLimitIdentifier("email", email);
  const ipBucket = hashRateLimitIdentifier("ip", req.ip || req.socket.remoteAddress || "unknown");
  const [emailLimit, ipLimit] = await Promise.all([
    reserveLoginBucket(accountBucket, 10),
    reserveLoginBucket(ipBucket, 30),
  ]);
  if (!emailLimit.allowed || !ipLimit.allowed) {
    rateLimitResponse(res, Math.max(
      emailLimit.allowed ? 1 : emailLimit.retryAfterSeconds,
      ipLimit.allowed ? 1 : ipLimit.retryAfterSeconds,
    ));
    return;
  }

  const result = await pool.query<UserRow>(
    `SELECT id::text, full_name AS name, email, role,
            is_active AS active, password_hash
     FROM users WHERE email = $1`,
    [email],
  );
  const account = result.rows[0];
  const passwordMatches = await verifyPassword(password, account?.password_hash ?? null);
  if (!account || !account.active || !passwordMatches) {
    sendError(res, 401, "INVALID_CREDENTIALS", "Invalid email or password");
    return;
  }

  const token = newToken();
  const expiresAt = new Date(
    Date.now() + (remember ? rememberDays * 24 : sessionHours) * 60 * 60 * 1000,
  );
  const client = await pool.connect();
  let sessionId: string;
  try {
    await client.query("BEGIN");
    const current = await client.query(
      `SELECT id FROM users
       WHERE id = $1 AND is_active = TRUE AND password_hash = $2
       FOR UPDATE`,
      [account.id, account.password_hash],
    );
    if (current.rowCount === 0) {
      await rollback(client);
      sendError(res, 401, "INVALID_CREDENTIALS", "Invalid email or password");
      return;
    }
    const previousSession = res.locals.auth as AuthSession | undefined;
    if (previousSession) {
      await client.query("DELETE FROM ercs_auth_sessions WHERE id = $1", [previousSession.sessionId]);
    }
    const preauth = readCookie(req, preauthCookie);
    if (preauth) {
      await client.query(
        "DELETE FROM ercs_auth_csrf_tokens WHERE preauth_hash = $1",
        [hashToken(preauth)],
      );
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO ercs_auth_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3) RETURNING id::text`,
      [account.id, hashToken(token), expiresAt],
    );
    sessionId = inserted.rows[0].id;
    await client.query(
      "DELETE FROM ercs_auth_login_buckets WHERE bucket_hash = ANY($1::char(64)[])",
      [[accountBucket, ipBucket]],
    );
    await client.query("COMMIT");
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }

  res.cookie(
    sessionCookie,
    token,
    cookieOptions(remember ? rememberDays * 24 * 60 * 60 * 1000 : undefined),
  );
  clearCookie(res, preauthCookie);
  res.status(200).json({ data: safeUser(account) });
});

authRouter.post("/logout", requireAuth, requireCsrf, async (_req, res) => {
  const session = res.locals.auth as AuthSession;
  await pool.query("DELETE FROM ercs_auth_sessions WHERE id = $1", [session.sessionId]);
  clearCookie(res, sessionCookie);
  clearCookie(res, preauthCookie);
  res.status(204).end();
});

authRouter.post("/activate", requireCsrf, async (req, res) => {
  const body = req.body;
  const token = validBody(body) && typeof body.token === "string" ? body.token : "";
  const name = validBody(body) ? normalizeName(body.name) : undefined;
  const email = validBody(body) ? normalizeEmail(body.email) : undefined;
  const password = validBody(body) ? body.password : undefined;
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(token) || !name || !email ||
    !validPassword(password)
  ) {
    sendError(res, 400, "VALIDATION_ERROR", "Enter your invited email, name, and a password that meets the security requirements");
    return;
  }

  const activationLimit = await reserveLoginBucket(
    hashRateLimitIdentifier("activation-ip", req.ip || req.socket.remoteAddress || "unknown"),
    20,
  );
  if (!activationLimit.allowed) {
    rateLimitResponse(res, activationLimit.retryAfterSeconds);
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const invitation = await client.query<{ user_id: string }>(
      `SELECT invitation.user_id::text
       FROM ercs_auth_invitations invitation
       JOIN users account ON account.id = invitation.user_id
       WHERE invitation.token_hash = $1 AND account.email = $2
         AND invitation.used_at IS NULL AND invitation.expires_at > NOW()
         AND account.is_active = FALSE
       FOR UPDATE OF invitation, account`,
      [hashToken(token), email],
    );
    if (invitation.rowCount === 0) {
      await rollback(client);
      sendError(res, 400, "INVITATION_INVALID", "This invitation is invalid or has expired");
      return;
    }

    const passwordHash = await hashPassword(password);
    await client.query(
      `UPDATE users SET full_name = $2, password_hash = $3,
         is_active = TRUE, updated_at = NOW()
       WHERE id = $1`,
      [invitation.rows[0].user_id, name, passwordHash],
    );
    await client.query(
      `UPDATE ercs_auth_invitations SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [invitation.rows[0].user_id],
    );
    await client.query("COMMIT");
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }

  res.status(200).json({ success: true, message: "Account activated. You can now sign in." });
});

authRouter.post("/change-password", requireAuth, requireCsrf, async (req, res) => {
  const body = req.body;
  const currentPassword = validBody(body) ? body.current_password : undefined;
  const newPassword = validBody(body) ? body.password : undefined;
  const session = res.locals.auth as AuthSession;
  if (typeof currentPassword !== "string" || !validPassword(newPassword)) {
    sendError(res, 400, "VALIDATION_ERROR", "Enter your current password and a password that meets the security requirements");
    return;
  }

  const accountResult = await pool.query<{ id: string; password_hash: string | null }>(
    "SELECT id::text, password_hash FROM users WHERE id = $1 AND is_active = TRUE",
    [session.user.id],
  );
  const account = accountResult.rows[0];
  if (!account || !(await verifyPassword(currentPassword, account.password_hash))) {
    sendError(res, 400, "CURRENT_PASSWORD_INVALID", "Your current password is incorrect");
    return;
  }
  if (await verifyPassword(newPassword, account.password_hash)) {
    sendError(res, 400, "PASSWORD_UNCHANGED", "Choose a password you have not used for this account");
    return;
  }

  const newHash = await hashPassword(newPassword);
  await pool.query(
    "UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1",
    [session.user.id, newHash],
  );
  await pool.query("DELETE FROM ercs_auth_sessions WHERE user_id = $1", [session.user.id]);
  clearCookie(res, sessionCookie);
  clearCookie(res, preauthCookie);
  res.status(200).json({ success: true, message: "Password changed. Sign in with your new password." });
});

export const profileRouter = Router();
profileRouter.patch("/", requireAuth, requireCsrf, async (req, res) => {
  const name = validBody(req.body) ? normalizeName(req.body.name) : undefined;
  if (!name) {
    sendError(res, 400, "VALIDATION_ERROR", "Name must be between 2 and 100 characters");
    return;
  }
  const session = res.locals.auth as AuthSession;
  const result = await pool.query(
    `UPDATE users SET full_name = $2, updated_at = NOW()
     WHERE id = $1 AND is_active = TRUE
     RETURNING id::text, full_name AS name, email, role, is_active AS active`,
    [session.user.id, name],
  );
  if (result.rowCount === 0) {
    sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue");
    return;
  }
  res.status(200).json({ data: safeUser(result.rows[0]) });
});

export const usersRouter = Router();
usersRouter.use(requireAuth);

usersRouter.get("/", requireRole("administrator"), async (req, res) => {
  const page = Math.min(1_000_000, Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1));
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize ?? "25"), 10) || 25));
  const count = await pool.query<{ total: string }>(
    "SELECT COUNT(*)::text AS total FROM users",
  );
  const result = await pool.query(
    `SELECT id::text, full_name AS name, email, role, is_active AS active, created_at, updated_at
     FROM users ORDER BY created_at DESC, id DESC
     LIMIT $1 OFFSET $2`,
    [pageSize, (page - 1) * pageSize],
  );
  res.status(200).json({
    data: result.rows.map(safeUser),
    meta: { total: Number(count.rows[0].total), page, pageSize },
  });
});

usersRouter.post("/", requireCsrf, requireRole("administrator"), async (req, res) => {
  const body = req.body;
  const email = validBody(body) ? normalizeEmail(body.email) : undefined;
  const role = validBody(body) ? body.role : undefined;
  if (!email || typeof role !== "string" || !roles.includes(role as Role)) {
    sendError(res, 400, "VALIDATION_ERROR", "Enter a valid email address and account role");
    return;
  }

  const session = res.locals.auth as AuthSession;
  const token = newToken();
  const placeholderHash = await hashPassword(newToken());
  const client = await pool.connect();
  let invitedUser: PublicUser;
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [email],
    );
    const existing = await client.query<{
      id: string;
      name: string;
      email: string;
      role: string;
      active: boolean;
      organization_name: string;
    }>(
      `SELECT id::text, full_name AS name, email, role,
              is_active AS active, organization_name
       FROM users WHERE email = $1 FOR UPDATE`,
      [email],
    );

    if (existing.rows[0]?.active) {
      await rollback(client);
      sendError(res, 409, "ACCOUNT_EXISTS", "An active account already uses this email");
      return;
    }
    if (
      existing.rows[0] &&
      existing.rows[0].organization_name !== session.organizationName
    ) {
      await rollback(client);
      sendError(res, 409, "ORGANIZATION_MISMATCH", "This email belongs to a different organization");
      return;
    }

    if (existing.rowCount) {
      const updated = await client.query(
        `UPDATE users SET role = $2, password_hash = $3, is_active = FALSE,
           updated_at = NOW()
         WHERE id = $1
         RETURNING id::text, full_name AS name, email, role,
                   is_active AS active`,
        [existing.rows[0].id, role, placeholderHash],
      );
      invitedUser = safeUser(updated.rows[0]);
      await client.query(
        "UPDATE ercs_auth_invitations SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL",
        [invitedUser.id],
      );
    } else {
      const inserted = await client.query(
        `INSERT INTO users
           (full_name, organization_name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         RETURNING id::text, full_name AS name, email, role,
                   is_active AS active`,
        [email.split("@")[0].slice(0, 100), session.organizationName, email, placeholderHash, role],
      );
      invitedUser = safeUser(inserted.rows[0]);
    }
    await client.query(
      `INSERT INTO ercs_auth_invitations (user_id, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')`,
      [invitedUser.id, hashToken(token), session.user.id],
    );
    await client.query("COMMIT");
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }

  const activationUrl = new URL("/register", process.env.FRONTEND_URL || "http://127.0.0.1:5173");
  activationUrl.searchParams.set("token", token);
  res.status(201).json({ data: { ...invitedUser, activationUrl: activationUrl.toString() } });
});

usersRouter.get("/:id", requireRole("administrator"), async (req, res) => {
  const id = uuidId(req.params.id);
  if (!id) {
    sendError(res, 400, "INVALID_ID", "User ID must be a UUID");
    return;
  }
  const result = await pool.query(
    `SELECT id::text, full_name AS name, email, role,
            is_active AS active, created_at, updated_at
     FROM users WHERE id = $1`,
    [id],
  );
  if (result.rowCount === 0) {
    sendError(res, 404, "USER_NOT_FOUND", "User not found");
    return;
  }
  res.status(200).json({ data: safeUser(result.rows[0]) });
});

usersRouter.patch("/:id", requireCsrf, requireRole("administrator"), async (req, res) => {
  const id = uuidId(req.params.id);
  if (!id) {
    sendError(res, 400, "INVALID_ID", "User ID must be a UUID");
    return;
  }
  if (!validBody(req.body) || typeof req.body.active !== "boolean") {
    sendError(res, 400, "VALIDATION_ERROR", "active must be a boolean");
    return;
  }

  const session = res.locals.auth as AuthSession;
  if (id === session.user.id && !req.body.active) {
    sendError(res, 409, "LAST_ADMIN", "You cannot deactivate your own administrator account");
    return;
  }

  const client = await pool.connect();
  let updated: Record<string, unknown> | undefined;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(731992104)");
    const target = await client.query<{
      id: string;
      role: string;
      password_hash: string;
    }>(
      "SELECT id::text, role, password_hash FROM users WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (target.rowCount === 0) {
      await rollback(client);
      sendError(res, 404, "USER_NOT_FOUND", "User not found");
      return;
    }
    if (!req.body.active && target.rows[0].role === "administrator") {
      const admins = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM users
         WHERE role = 'administrator' AND is_active = TRUE AND id <> $1`,
        [id],
      );
      if (Number(admins.rows[0].count) === 0) {
        await rollback(client);
        sendError(res, 409, "LAST_ADMIN", "At least one active administrator is required");
        return;
      }
    }
    const result = await client.query(
      `UPDATE users SET is_active = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING id::text, full_name AS name, email, role,
                 is_active AS active`,
      [id, req.body.active],
    );
    updated = safeUser(result.rows[0]) as unknown as Record<string, unknown>;
    if (!req.body.active) {
      await client.query("DELETE FROM ercs_auth_sessions WHERE user_id = $1", [id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }

  res.status(200).json({ data: updated });
});
