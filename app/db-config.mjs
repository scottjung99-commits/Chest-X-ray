export const dbHost = process.env.DB_HOST || "127.0.0.1";
export const dbPort = Number(process.env.DB_PORT || 3307);
export const dbName = process.env.DB_NAME || "raytalk";
export const dbUser = process.env.DB_USER || "raytalk";
export function validateDbTarget() {
  if (dbHost !== "127.0.0.1" || !Number.isInteger(dbPort) || dbPort < 1024 || dbPort > 65535 ||
      !/^[A-Za-z0-9_]{1,64}$/.test(dbName) || !dbUser) throw new Error("MySQL 연결 설정을 확인해 주세요.");
}
export function readInstanceId() {
  const value = process.env.RAYTALK_DB_INSTANCE;
  if (!/^[a-f0-9-]{36}$/i.test(value || "")) throw new Error("런처에서 데이터베이스를 준비한 후 실행해 주세요.");
  return value;
}
