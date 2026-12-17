import { fileURLToPath } from "node:url";
import express from "express";
import mysql from "mysql2/promise";
import { authErrorResponse, createAuth } from "./auth.mjs";
import { loadPrivacy } from "./privacy.mjs";
import { accountProfilesReady } from "./account-profiles.mjs";
import { createModelClient } from "./model-client.mjs";
import { createGradcamCleanup, createGradcamStore } from "./gradcam-store.mjs";
import { createRecordsRouter } from "./records.mjs";
import { createOllamaClient } from "./ollama.mjs";
import { dbHost, dbPort, dbName, dbUser, readInstanceId, validateDbTarget } from "./db-config.mjs";

const publicDirectory = fileURLToPath(new URL("./public", import.meta.url));
const workspacePage = fileURLToPath(new URL("./views/workspace.html", import.meta.url));
const workspaceScript = fileURLToPath(new URL("./views/workspace.js", import.meta.url));
const loopback = "127.0.0.1";
const defaultGradcamDirectory = fileURLToPath(new URL("./private-data/gradcam", import.meta.url));

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(name + " 환경 변수가 필요합니다.");
  return value;
}

function readConfig() {
  const port = Number(process.env.PORT || 3000);
  validateDbTarget(process.env);
  const instanceId = readInstanceId();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("포트 번호를 확인해 주세요.");
  }
  const host = `${loopback}:${port}`;
  const origin = new URL("http://" + host).origin;
  if (process.env.APP_ORIGIN && process.env.APP_ORIGIN !== origin) {
    throw new Error("APP_ORIGIN을 " + origin + "으로 설정해 주세요. 이 버전은 이 PC에서만 실행됩니다.");
  }

  const key = required("AUTH_RATE_SECRET");
  if (!/^[a-f0-9]{64}$/i.test(key) || /^0{64}$/.test(key)) throw new Error("AUTH_RATE_SECRET에는 무작위 32바이트의 16진수 값이 필요합니다.");

  return {
    origin,
    instanceId,
    host: new URL(origin).host,
    port,
    rateSecret: Buffer.from(key, "hex"),
    privacy: loadPrivacy(process.env),
    python: process.env.PYTHON_BIN || "python",
    gradcamDirectory: process.env.GRADCAM_DIR || defaultGradcamDirectory,
    db: {
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: process.env.DB_PASSWORD || "",
      database: dbName,
      charset: "utf8mb4",
      supportBigNumbers: true,
      bigNumberStrings: true,
      connectTimeout: 5000,
      waitForConnections: true,
      connectionLimit: 8,
      queueLimit: 32,
    },
  };
}

async function start(config) {
  const gradcamStore = await createGradcamStore(config.gradcamDirectory, publicDirectory, config.privacy);
  const pool = mysql.createPool(config.db);
  try {
    const [[{ id }]] = await pool.query("SELECT @@server_uuid AS id");
    if (id !== config.instanceId) throw Object.assign(new Error(), { code: "CXR_INSTANCE_MISMATCH" });
    if (!await accountProfilesReady(pool)) throw Object.assign(new Error(), { code: "CXR_SCHEMA_UPGRADE_REQUIRED" });
    await pool.execute("SELECT id, login_key, profile_cipher, password_hash FROM users LIMIT 0");
    await pool.execute("SELECT token_hash, user_id, expires_at FROM auth_sessions LIMIT 0");
    await pool.execute("SELECT bucket_key, attempts, expires_at FROM auth_rate_limits LIMIT 0");
    await pool.execute("SELECT gradcam_ref FROM gradcam_cleanup LIMIT 0");
    await pool.execute("SELECT seq, user_id, patient_name, patient_number, estimated_diseases, gradcam_ref, model_context FROM analyses LIMIT 0");
  } catch (error) {
    await pool.end();
    const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? " (" + error.code + ")" : "";
    throw new Error("MySQL 연결 또는 스키마 확인 실패" + code + ". 런처의 연결 설정을 확인해 주세요.");
  }

  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
    if (req.get("host") !== config.host) {
      return res.status(400).send("이 PC의 주소 127.0.0.1로 접속해 주세요.");
    }
    next();
  });
  const cleanupGradcams = createGradcamCleanup(pool, gradcamStore);
  const auth = createAuth(pool, config, config.privacy, cleanupGradcams);
  const model = createModelClient(config.python);
  app.get("/", async (req, res, next) => {
    if (await auth.getSession(req)) return res.redirect(303, "/workspace");
    next();
  });
  app.get("/workspace", async (req, res) => {
    if (!(await auth.getSession(req))) return res.redirect(303, "/");
    res.sendFile(workspacePage, { cacheControl: false, lastModified: false });
  });
  app.get("/workspace.js", auth.requireUser, (_req, res) => {
    res.sendFile(workspaceScript, { cacheControl: false, lastModified: false });
  });
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(cleanup);
    server.close(async () => { model.stop(); await pool.end(); });
    server.closeIdleConnections();
  }
  app.get("/api/health", (_req, res) => res.json({ application: "RayTalk", source: "CheXpert_1125", instance: process.env.RAYTALK_INSTANCE }));
  app.post("/_control/stop", (req, res) => {
    if (!process.env.RAYTALK_CONTROL_TOKEN || req.get("X-RayTalk-Control") !== process.env.RAYTALK_CONTROL_TOKEN) return res.sendStatus(403);
    res.json({ stopping: true });
    setTimeout(() => { void shutdown(); }, 200);
  });
  app.use("/api/auth", auth.router);
  app.use("/api/records", createRecordsRouter(pool, config, config.privacy, auth, model, gradcamStore, createOllamaClient(), cleanupGradcams));
  app.use("/api", (_req, res) => res.status(404).json({ message: "요청을 찾을 수 없습니다." }));
  app.use(express.static(publicDirectory, {
    cacheControl: false,
    etag: false,
    lastModified: false,
    dotfiles: "ignore",
    redirect: false,
  }));
  app.use((_req, res) => res.status(404).send("페이지를 찾을 수 없습니다."));
  app.use(authErrorResponse);

  async function purgeExpiredRows() {
    try {
      await pool.execute("DELETE FROM auth_sessions WHERE expires_at <= UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT 1000");
      await pool.execute("DELETE FROM auth_rate_limits WHERE expires_at <= UTC_TIMESTAMP(6) ORDER BY expires_at LIMIT 1000");
    } catch {
      console.error("만료된 인증 데이터 정리 실패");
    }
  }
  const server = app.listen(config.port, loopback, () => console.log("RayTalk 실행 중 · " + config.origin));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  const cleanup = setInterval(() => {
    void purgeExpiredRows();
    void cleanupGradcams();
  }, 15 * 60 * 1000);
  void cleanupGradcams();
  cleanup.unref();
  server.on("error", async (error) => {
    console.error(error.code === "EADDRINUSE" ? "앱 포트를 이미 사용 중입니다." : "HTTP 서버를 시작할 수 없습니다.");
    clearInterval(cleanup);
    model.stop();
    await pool.end();
    process.exitCode = 1;
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      void shutdown();
    });
  }
}

try {
  await start(readConfig());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
