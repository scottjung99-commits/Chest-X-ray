import { createHash, createHmac, pbkdf2, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import express from "express";
import { accountKey, encryptAccountProfile, normalizeUsername, readAccountProfile } from "./account-profiles.mjs";

const derivePbkdf2 = promisify(pbkdf2);
const deriveScrypt = promisify(scrypt);
const scryptOptions = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const passwordVersion = "pbkdf2-sha256-v1";
const passwordIterations = 600_000;
const dummySalt = randomBytes(16);
const dummyKey = randomBytes(32);
const sessionSeconds = 8 * 60 * 60;
const invalidLogin = "아이디 또는 비밀번호를 확인해 주세요.";
const busyMessage = "요청이 많습니다. 잠시 후 다시 시도해 주세요.";
let hashJobs = 0;

export class RequestError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function passwordKey(password, salt, version) {
  if (hashJobs >= 4) throw new RequestError(429, busyMessage, 3);
  hashJobs += 1;
  try {
    if (version === "scrypt-v1") return await deriveScrypt(password, salt, 32, scryptOptions);
    return await derivePbkdf2(password, salt, passwordIterations, 32, "sha256");
  } finally {
    hashJobs -= 1;
  }
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await passwordKey(password, salt, passwordVersion);
  return [passwordVersion, salt.toString("hex"), key.toString("hex")].join(":");
}

async function verifyPassword(password, storedHash) {
  const parsed = /^(pbkdf2-sha256-v1|scrypt-v1):([0-9a-f]{32}):([0-9a-f]{64})$/.exec(storedHash ?? "");
  const version = parsed?.[1] ?? passwordVersion;
  const salt = parsed ? Buffer.from(parsed[2], "hex") : dummySalt;
  const expected = parsed ? Buffer.from(parsed[3], "hex") : dummyKey;
  const actual = await passwordKey(password, salt, version);
  return timingSafeEqual(actual, expected) && parsed !== null;
}

function sessionHash(token) {
  return createHash("sha256").update(token, "ascii").digest();
}

export async function inTransaction(pool, work) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // A failed rollback cannot replace the original database error.
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function newSession(connection, userId, previousTokenHash) {
  const token = randomBytes(32).toString("base64url");
  if (previousTokenHash) {
    await connection.execute("DELETE FROM auth_sessions WHERE token_hash = ?", [previousTokenHash]);
  }
  await connection.execute(
    "INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(6) + INTERVAL ? SECOND)",
    [sessionHash(token), userId, sessionSeconds],
  );
  return token;
}

export async function enforceRateLimit(pool, secret, kind, value, limit, windowSeconds) {
  const bucket = createHmac("sha256", secret).update(kind + "\0" + value).digest();
  const state = await inTransaction(pool, async (connection) => {
    await connection.execute(
      `INSERT INTO auth_rate_limits (bucket_key, attempts, expires_at)
       VALUES (?, 1, UTC_TIMESTAMP(6) + INTERVAL ? SECOND)
       ON DUPLICATE KEY UPDATE
         attempts = IF(expires_at <= UTC_TIMESTAMP(6), 1, LEAST(attempts + 1, ?)),
         expires_at = IF(expires_at <= UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL ? SECOND, expires_at)`,
      [bucket, windowSeconds, limit + 1, windowSeconds],
    );
    const [[row]] = await connection.execute(
      `SELECT attempts, GREATEST(1, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(6), expires_at) + 1) AS retry_after
       FROM auth_rate_limits WHERE bucket_key = ?`,
      [bucket],
    );
    return row;
  });
  if (state.attempts > limit) throw new RequestError(429, busyMessage, state.retry_after);
}

function normalizeName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().normalize("NFC");
  return name && [...name].length <= 40 && !/[\p{Cc}\p{Cs}]/u.test(name) ? name : null;
}

function validPassword(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) return false;
  const length = [...value].length;
  return length >= 10 && length <= 128 && /[A-Z]/.test(value) && /[a-z]/.test(value) &&
    /[0-9]/.test(value) && /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(value);
}

export function sameOrigin(origin) {
  return (req, _res, next) => {
    if (req.get("origin") !== origin || (req.get("sec-fetch-site") && req.get("sec-fetch-site") !== "same-origin")) {
      return next(new RequestError(403, "요청 출처를 확인할 수 없습니다."));
    }
    next();
  };
}

export const requireJson = (req, _res, next) => {
  if (!req.is("application/json")) return next(new RequestError(415, "지원하지 않는 요청 형식입니다."));
  next();
};

export function createAuth(pool, { origin, rateSecret }, privacy, cleanupGradcams) {
  const router = express.Router();
  const cookieName = "cxr_session";
  const cookie = { httpOnly: true, sameSite: "strict", path: "/" };
  const json = express.json({ limit: "4kb", inflate: false });
  const localOrigin = sameOrigin(origin);

  function tokenFromRequest(req) {
    const cookies = (req.get("cookie") ?? "").split(";").map((part) => part.trim());
    const matching = cookies.filter((part) => part.startsWith(cookieName + "="));
    if (matching.length !== 1) return null;
    const value = matching[0].slice(cookieName.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? sessionHash(value) : null;
  }

  async function getSession(req) {
    const token = tokenFromRequest(req);
    if (!token) return null;
    const [[user]] = await pool.execute(
      `SELECT users.id, users.login_key, users.profile_cipher FROM auth_sessions
       JOIN users ON users.id = auth_sessions.user_id
       WHERE token_hash = ? AND expires_at > UTC_TIMESTAMP(6)`,
      [token],
    );
    if (!user) return null;
    const profile = readAccountProfile(privacy, user);
    return profile ? { user: { id: user.id, profile }, token } : null;
  }

  async function requireUser(req, _res, next) {
    const session = await getSession(req);
    if (!session) throw new RequestError(401, "로그인해 주세요.");
    req.cxrUser = session.user;
    req.cxrSessionHash = session.token;
    next();
  }

  router.post("/signup", localOrigin, requireJson, json, async (req, res) => {
    await enforceRateLimit(pool, rateSecret, "signup-ip", req.ip, 6, 60);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        Object.keys(req.body).some(key => !["username", "name", "password"].includes(key))) {
      throw new RequestError(400, "아이디, 이름, 비밀번호만 입력해 주세요.");
    }
    const { username: rawUsername, name: rawName, password } = req.body;
    const username = normalizeUsername(rawUsername);
    const name = normalizeName(rawName);
    if (!username) throw new RequestError(400, "아이디는 영문·숫자로 시작하는 3~32자로 입력해 주세요.");
    if (!name) throw new RequestError(400, "이름은 1~40자로 입력해 주세요.");
    if (!validPassword(password)) throw new RequestError(400, "비밀번호는 10~128자이며 영문 대문자·소문자·숫자·특수문자를 각각 포함해야 합니다.");

    const key = accountKey(privacy, username);
    const encryptedProfile = encryptAccountProfile(privacy, key, { username, name });
    const passwordHash = await hashPassword(password);
    try {
      await pool.execute(
        "INSERT INTO users (login_key, profile_cipher, password_hash) VALUES (?, ?, ?)",
        [key, encryptedProfile, passwordHash],
      );
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") throw new RequestError(409, "이미 사용 중인 아이디입니다.");
      throw error;
    }
    res.status(201).json({ registered: true });
  });

  router.post("/login", localOrigin, requireJson, json, async (req, res) => {
    await enforceRateLimit(pool, rateSecret, "login-local-ip", req.ip, 30, 60);
    const { username: rawUsername, password } = req.body ?? {};
    const username = normalizeUsername(rawUsername);
    if (!username || typeof password !== "string" || !password || [...password].length > 128) {
      throw new RequestError(401, invalidLogin);
    }

    const [[user]] = await pool.execute(
      "SELECT id, login_key, profile_cipher, password_hash FROM users WHERE login_key = ?",
      [accountKey(privacy, username)],
    );
    const valid = await verifyPassword(password, user?.password_hash);
    if (!user || !valid) throw new RequestError(401, invalidLogin);

    const details = readAccountProfile(privacy, user);
    if (!details || normalizeUsername(details.username) !== username) throw new RequestError(401, invalidLogin);
    const previous = tokenFromRequest(req);
    const token = await inTransaction(pool, (connection) => newSession(connection, user.id, previous));
    res.cookie(cookieName, token, { ...cookie, maxAge: sessionSeconds * 1000 });
    res.json(details);
  });

  router.get("/me", requireUser, (req, res) => res.json(req.cxrUser.profile));

  router.post("/withdraw", localOrigin, requireJson, requireUser, json, async (req, res) => {
    const { id: userId } = req.cxrUser;
    if (req.body?.username !== req.cxrUser.profile.username) {
      throw new RequestError(409, "로그인한 계정이 변경되었습니다. 새로고침 후 다시 확인해 주세요.");
    }
    await enforceRateLimit(pool, rateSecret, "withdraw-account", String(userId), 6, 60);
    const password = req.body?.password;
    if (typeof password !== "string" || !password || [...password].length > 128) {
      throw new RequestError(400, "현재 비밀번호를 입력해 주세요.");
    }
    const [[user]] = await pool.execute("SELECT password_hash FROM users WHERE id = ?", [userId]);
    if (!user) throw new RequestError(401, "다시 로그인해 주세요.");
    if (!await verifyPassword(password, user.password_hash)) {
      throw new RequestError(403, "비밀번호가 일치하지 않습니다.");
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await inTransaction(pool, async (connection) => {
          // The user lock waits for analysis inserts that still hold the foreign-key lock.
          const [[account]] = await connection.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [userId]);
          if (!account) throw new RequestError(401, "다시 로그인해 주세요.");
          const [[session]] = await connection.execute(
            "SELECT 1 FROM auth_sessions WHERE token_hash = ? AND user_id = ? AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE",
            [req.cxrSessionHash, userId],
          );
          if (!session) throw new RequestError(401, "다시 로그인해 주세요.");
          await connection.execute(
            `INSERT INTO gradcam_cleanup (gradcam_ref)
             SELECT gradcam_ref FROM analyses WHERE user_id = ? AND gradcam_ref IS NOT NULL`,
            [userId],
          );
          await connection.execute("DELETE FROM users WHERE id = ?", [userId]);
        });
        break;
      } catch (error) {
        if (error.code !== "ER_LOCK_DEADLOCK" || attempt >= 2) throw error;
      }
    }

    void cleanupGradcams();
    res.clearCookie(cookieName, cookie).status(204).end();
  });

  router.post("/logout", localOrigin, requireJson, json, async (req, res) => {
    const token = tokenFromRequest(req);
    if (token) await pool.execute("DELETE FROM auth_sessions WHERE token_hash = ?", [token]);
    res.clearCookie(cookieName, cookie).status(204).end();
  });

  return { router, requireUser, getSession };
}

export function authErrorResponse(error, _req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof RequestError) {
    if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
    return res.status(error.status).json({ message: error.message });
  }
  if (error.type === "entity.too.large") return res.status(413).json({ message: "입력값이 너무 깁니다." });
  if (error.type === "encoding.unsupported" || error.type === "charset.unsupported") {
    return res.status(415).json({ message: "지원하지 않는 요청 형식입니다." });
  }
  if (error.type === "entity.parse.failed") return res.status(400).json({ message: "입력 형식을 확인해 주세요." });
  console.error("API 요청 처리 실패");
  return res.status(503).json({ message: "서버에서 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요." });
}
