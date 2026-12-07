import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import bcrypt from "bcryptjs";

export const roles = [
  "administrator",
  "coordinator",
  "resource_manager",
  "field_officer",
  "viewer",
] as const;

export type Role = (typeof roles)[number];

const passwordKeyLength = 64;
const scryptOptions = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const rateLimitKey = createHash("sha256")
  .update(process.env.DATABASE_URL ?? "ercs-local-rate-limit")
  .digest();

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function hashRateLimitIdentifier(kind: string, value: string): string {
  return createHmac("sha256", rateLimitKey)
    .update(`${kind}\0${value}`)
    .digest("hex");
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, passwordKeyLength, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await deriveKey(password, salt);
  return [
    "scrypt",
    scryptOptions.N,
    scryptOptions.r,
    scryptOptions.p,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  if (!encoded) {
    await deriveKey(password, Buffer.alloc(16));
    return false;
  }

  if (/^\$2[aby]\$\d\d\$/.test(encoded)) {
    try {
      return await bcrypt.compare(password, encoded);
    } catch {
      await deriveKey(password, Buffer.alloc(16));
      return false;
    }
  }

  const [algorithm, n, r, p, saltText, keyText, extra] = encoded.split("$");
  if (
    algorithm !== "scrypt" ||
    n !== String(scryptOptions.N) ||
    r !== String(scryptOptions.r) ||
    p !== String(scryptOptions.p) ||
    !saltText ||
    !keyText ||
    extra !== undefined
  ) {
    await deriveKey(password, Buffer.alloc(16));
    return false;
  }

  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(saltText, "base64url");
    expected = Buffer.from(keyText, "base64url");
  } catch {
    await deriveKey(password, Buffer.alloc(16));
    return false;
  }

  if (salt.length !== 16 || expected.length !== passwordKeyLength) {
    await deriveKey(password, Buffer.alloc(16));
    return false;
  }

  const actual = await deriveKey(password, salt);
  return timingSafeEqual(actual, expected);
}

export function normalizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ? email
    : undefined;
}

export function validPassword(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 12 &&
    value.length <= 128 &&
    /[a-z]/.test(value) &&
    /[A-Z]/.test(value) &&
    /\d/.test(value)
  );
}

export function normalizeName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length >= 2 && name.length <= 100 ? name : undefined;
}
