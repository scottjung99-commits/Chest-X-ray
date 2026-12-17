export function normalizeUsername(value) {
  if (typeof value !== "string") return null;
  const username = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(username) ? username : null;
}

export function accountKey(privacy, username) {
  return privacy.index(username, "account login");
}

export function encryptAccountProfile(privacy, key, { username, name }) {
  if (!normalizeUsername(username) || typeof name !== "string") throw new Error("회원 아이디와 이름을 확인해 주세요.");
  return privacy.encrypt(JSON.stringify({ username, name }), "account profile", key.toString("hex"));
}

export function readAccountProfile(privacy, row) {
  const { username, name } = JSON.parse(privacy.decrypt(row.profile_cipher, "account profile", row.login_key.toString("hex")));
  if (!normalizeUsername(username) || typeof name !== "string") return null;
  return { username, name };
}

export async function accountProfilesReady(connection) {
  const [columns] = await connection.query("SHOW COLUMNS FROM users WHERE Field IN ('login_key', 'profile_cipher')");
  return columns.length === 2 && columns.every((column) => column.Null === "NO");
}

export async function migrateAccountProfiles(connection, privacy) {
  const [columns] = await connection.query("SHOW COLUMNS FROM users");
  const fields = new Set(columns.map((column) => column.Field));
  if (!fields.has("name")) return;

  if (!fields.has("username")) throw new Error("기존 사용자 테이블에 아이디가 없습니다. 계정 전환이 필요합니다.");
  const supported = new Set(["id", "username", "name", "login_key", "profile_cipher", "password_hash", "created_at"]);
  if (columns.some(c => !supported.has(c.Field) && c.Null === "NO" && c.Default === null && !c.Extra)) {
    throw new Error("기존 사용자 테이블에 지원하지 않는 필수 항목이 있습니다. 기존 계정 구조를 확인해 주세요.");
  }
  const [original] = await connection.query("SELECT username, name FROM users");
  if (original.some(user => !normalizeUsername(user.username) || typeof user.name !== "string")) {
    throw new Error("기존 회원의 아이디와 이름을 확인한 뒤 다시 실행하세요.");
  }

  if (!fields.has("login_key")) {
    await connection.query(`ALTER TABLE users
      ADD COLUMN login_key BINARY(32) NULL,
      ADD COLUMN profile_cipher VARBINARY(4096) NULL,
      ADD UNIQUE KEY users_login_key_unique (login_key)`);
  }

  await connection.beginTransaction();
  try {
    const [users] = await connection.query("SELECT id, username, name FROM users FOR UPDATE");
    for (const user of users) {
      const username = normalizeUsername(user.username);
      if (!username) throw new Error("아이디가 없는 기존 회원을 확인한 뒤 다시 실행하세요.");
      const key = accountKey(privacy, username);
      const profile = encryptAccountProfile(privacy, key, { username, name: user.name });
      await connection.execute("UPDATE users SET login_key = ?, profile_cipher = ? WHERE id = ?", [key, profile, user.id]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  }

  await connection.query(`ALTER TABLE users
    MODIFY COLUMN login_key BINARY(32) NOT NULL,
    MODIFY COLUMN profile_cipher VARBINARY(4096) NOT NULL,
    DROP COLUMN username,
    DROP COLUMN name`);
}
