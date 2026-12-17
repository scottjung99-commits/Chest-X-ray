import { constants } from "node:fs";
import { mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const maxPng = 2 * 1024 * 1024;
const overhead = 28;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

const magic = Buffer.from("RTCAM1");
const maxFrames = 7;
const maxStored = magic.length + 1 + 4 * maxFrames + maxFrames * 1024 * 1024;

function validPng(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length <= maxPng &&
    bytes.subarray(0, pngSignature.length).equals(pngSignature);
}

export function packGradcams(overview, individual) {
  if (!individual.length) return overview;
  const frames = [overview, ...individual];
  if (frames.length > maxFrames || !frames.every(validPng)) throw new Error("Invalid Grad-CAM frames");
  const head = Buffer.alloc(magic.length + 1 + frames.length * 4);
  magic.copy(head);
  head[magic.length] = frames.length;
  frames.forEach((png, index) => head.writeUInt32BE(png.length, magic.length + 1 + index * 4));
  const packed = Buffer.concat([head, ...frames]);
  if (packed.length > maxStored) throw new Error("Grad-CAM limit exceeded");
  return packed;
}

export function gradcamFrame(data, index = 0) {
  if (!Buffer.isBuffer(data) || !Number.isInteger(index) || index < 0) return null;
  if (validPng(data)) return index === 0 ? data : null;
  if (data.length > maxStored || !data.subarray(0, magic.length).equals(magic)) return null;
  const count = data[magic.length];
  let offset = magic.length + 1 + 4 * count;
  if (!count || count > maxFrames || index >= count || offset > data.length) return null;
  let result;
  for (let i = 0; i < count; i++) {
    const length = data.readUInt32BE(magic.length + 1 + 4 * i);
    const frame = data.subarray(offset, offset + length);
    if (frame.length !== length || !validPng(frame)) return null;
    if (i === index) result = frame;
    offset += length;
  }
  return offset === data.length ? result : null;
}

function within(parent, child) {
  const difference = relative(parent, child);
  return difference === "" || (!isAbsolute(difference) && difference !== ".." && !difference.startsWith(".." + sep));
}

function separateFromPublic(directory, publicDir) {
  if (within(publicDir, directory) || within(directory, publicDir)) {
    throw new Error("GRADCAM_DIR은 웹 공개 폴더와 겹치지 않는 전용 폴더여야 합니다.");
  }
}

export async function createGradcamStore(path, publicDir, privacy) {
  const requested = resolve(path);
  const publicRoot = await realpath(publicDir);
  separateFromPublic(requested, publicRoot);
  let ancestor = requested;
  let actualAncestor;
  for (;;) {
    try {
      actualAncestor = await realpath(ancestor);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      ancestor = resolve(ancestor, "..");
    }
  }
  separateFromPublic(resolve(actualAncestor, relative(ancestor, requested)), publicRoot);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const directory = await realpath(requested);
  separateFromPublic(directory, publicRoot);

  const status = await stat(directory);
  if (!status.isDirectory() || (process.getuid && (status.uid !== process.getuid() || (status.mode & 0o077)))) {
    throw new Error("GRADCAM_DIR은 서버 실행 계정 소유의 비공개 폴더여야 합니다. (Linux/macOS 권한 700)");
  }

  function filename(reference) {
    if (!Buffer.isBuffer(reference) || reference.length !== 16) throw new Error("Invalid Grad-CAM reference");
    return reference.toString("hex");
  }

  async function syncDirectory() {
    if (process.platform === "win32") return;
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  return {
    async save(reference, userId, requestId, png) {
      if (!gradcamFrame(png)) {
        throw new Error("Invalid Grad-CAM image");
      }
      const id = filename(reference);
      const file = join(directory, id + ".bin");
      const encrypted = privacy.encryptGradcam(png, userId, requestId, id);
      let created = false;
      try {
        const handle = await open(file, "wx", 0o600);
        created = true;
        try {
          await handle.writeFile(encrypted);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory();
      } catch (error) {
        if (created) await unlink(file).catch(() => console.error("Grad-CAM 미완료 파일 정리 실패"));
        throw error;
      }
    },

    async remove(reference) {
      try {
        await unlink(join(directory, filename(reference) + ".bin"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await syncDirectory();
    },

    async read(reference, userId, requestId) {
      const id = filename(reference);
      const path = join(directory, id + ".bin");
      let handle;
      try {
        handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size < overhead + pngSignature.length || info.size > maxStored + overhead) {
          throw new Error("Invalid stored Grad-CAM");
        }
        const data = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
          if (!bytesRead) throw new Error("Incomplete stored Grad-CAM");
          offset += bytesRead;
        }
        return privacy.decryptGradcam(data, userId, requestId, id);
      } finally {
        await handle.close();
      }
    },
  };
}

export function createGradcamCleanup(pool, store) {
  let running;
  let requested = false;
  async function drain() {
    let after = Buffer.alloc(0);
    for (;;) {
      const [rows] = await pool.execute(
        "SELECT gradcam_ref FROM gradcam_cleanup WHERE gradcam_ref > ? ORDER BY gradcam_ref LIMIT 100", [after],
      );
      if (!rows.length) return;
      for (const { gradcam_ref: reference } of rows) {
        try {
          await store.remove(reference);
          await pool.execute("DELETE FROM gradcam_cleanup WHERE gradcam_ref = ?", [reference]);
        } catch {
          console.error("Grad-CAM 파일 정리를 다음 실행 또는 정리 주기에 재시도합니다.");
        }
        after = reference;
      }
    }
  }
  return function cleanup() {
    requested = true;
    running ??= (async () => {
      while (requested) {
        requested = false;
        await drain();
      }
    })().catch(() => {
      console.error("Grad-CAM 정리 목록을 읽지 못했습니다.");
    }).finally(() => { running = undefined; });
    return running;
  };
}
