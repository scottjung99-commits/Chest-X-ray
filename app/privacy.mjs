import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

function seal(key, value, scope) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(scope), "utf8"));
  const content = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), content]);
}

function unseal(key, value, scope) {
  const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
  cipher.setAAD(Buffer.from(JSON.stringify(scope), "utf8"));
  cipher.setAuthTag(value.subarray(12, 28));
  return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
}

export function createPrivacy(key) {
  const derive = (label) => hkdfSync("sha256", key, "cxr-workspace-v2", label, 32);
  const encryption = derive("data encryption");
  const gradcamKey = derive("gradcam file encryption");
  const lookup = derive("exact search index");

  return {
    encrypt(value, ...scope) {
      return seal(encryption, Buffer.from(value, "utf8"), scope);
    },

    decrypt(value, ...scope) {
      return unseal(encryption, value, scope).toString("utf8");
    },

    encryptGradcam(png, userId, requestId, reference) {
      return seal(gradcamKey, png, ["gradcam-v1", userId, requestId, reference]);
    },

    decryptGradcam(content, userId, requestId, reference) {
      return unseal(gradcamKey, content, ["gradcam-v1", userId, requestId, reference]);
    },

    index(value, ...scope) {
      return createHmac("sha256", lookup).update(JSON.stringify([...scope, value]), "utf8").digest();
    },
  };
}

export function loadPrivacy({ DATA_ENCRYPTION_KEY: key, AUTH_RATE_SECRET: rateKey }) {
  if (!/^[a-f0-9]{64}$/i.test(key ?? "") || /^0{64}$/.test(key) || key.toLowerCase() === rateKey?.toLowerCase()) {
    throw new Error("DATA_ENCRYPTION_KEY에는 별도로 생성한 무작위 32바이트의 16진수 값이 필요합니다.");
  }
  return createPrivacy(Buffer.from(key, "hex"));
}
