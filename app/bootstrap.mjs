import mysql from "mysql2/promise";
import { dbHost, dbPort, dbName, dbUser, validateDbTarget } from "./db-config.mjs";
import { migrateAccountProfiles } from "./account-profiles.mjs";
import { loadPrivacy } from "./privacy.mjs";
validateDbTarget();
const connection = await mysql.createConnection({host:dbHost,port:dbPort,user:dbUser,password:process.env.DB_PASSWORD || "",charset:"utf8mb4",connectTimeout:5000});
try {
  await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4`);
  await connection.query(`USE \`${dbName}\``);
  await connection.query(`CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    login_key BINARY(32) NOT NULL UNIQUE, profile_cipher VARBINARY(4096) NOT NULL,
    password_hash VARCHAR(150) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await connection.query(`CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash BINARY(32) PRIMARY KEY,user_id BIGINT UNSIGNED NOT NULL,expires_at DATETIME(6) NOT NULL,
    KEY sessions_expiry(expires_at),KEY sessions_user(user_id),
    CONSTRAINT sessions_user_fk FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket_key BINARY(32) PRIMARY KEY, attempts SMALLINT UNSIGNED NOT NULL,expires_at DATETIME(6) NOT NULL,
    KEY rate_limits_expiry(expires_at)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS analyses (
    seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,user_id BIGINT UNSIGNED NOT NULL,
    request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    patient_name VARBINARY(400) NOT NULL,patient_number VARBINARY(96) NOT NULL,
    gender ENUM('female','male','other','unknown') NOT NULL,
    atelectasis DOUBLE NOT NULL,cardiomegaly DOUBLE NOT NULL,consolidation DOUBLE NOT NULL,
    edema DOUBLE NOT NULL,pleural_effusion DOUBLE NOT NULL,pneumothorax DOUBLE NOT NULL,
    estimated_diseases JSON NOT NULL,age_band ENUM('0-19','20-39','40-59','60-79','80+','unknown') NOT NULL,
    patient_name_key BINARY(32) NOT NULL,patient_number_key BINARY(32) NOT NULL,
    gradcam_ref BINARY(16) NULL,model_context MEDIUMBLOB NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE KEY analyses_request(user_id,request_id),UNIQUE KEY analyses_gradcam_unique(gradcam_ref),
    KEY analyses_latest(user_id,seq),KEY analyses_name_search(user_id,patient_name_key,seq),
    KEY analyses_number_search(user_id,patient_number_key,seq),KEY analyses_age_patient(user_id,age_band,patient_number_key),
    CONSTRAINT analyses_user_fk FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await connection.query("CREATE TABLE IF NOT EXISTS gradcam_cleanup (gradcam_ref BINARY(16) PRIMARY KEY) ENGINE=InnoDB");
  await migrateAccountProfiles(connection,loadPrivacy(process.env));
  const [columns] = await connection.query("SHOW COLUMNS FROM analyses WHERE Field='model_context'");
  if (!columns.length) await connection.query("ALTER TABLE analyses ADD COLUMN model_context MEDIUMBLOB NULL");
  else if (columns[0].Type.toLowerCase() !== "mediumblob") await connection.query("ALTER TABLE analyses MODIFY COLUMN model_context MEDIUMBLOB NULL");
  console.log("데이터베이스 구조 확인 완료");
} finally { await connection.end(); }
