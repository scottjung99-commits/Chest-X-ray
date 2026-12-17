import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { findings } from "./findings.mjs";
import { RequestError } from "./auth.mjs";

const script = fileURLToPath(new URL("./model/worker.py", import.meta.url));
const timeLimit = 150_000;
const failures = new Map([
  ["start", "이미지 분석용 Python을 실행하지 못했습니다. RayTalk 가상환경을 확인해 주세요."],
  ["exit", "분석 프로세스가 응답 전에 종료되었습니다. 메모리와 Python 실행 환경을 확인해 주세요."],
  ["timeout", "이미지 분석이 150초 안에 끝나지 않았습니다."],
  ["protocol", "이미지 분석 모듈의 응답 형식을 확인할 수 없습니다."],
  ["source_missing", "분석 코드가 누락되었습니다. raytalk_model 폴더를 확인해 주세요."],
  ["package_missing", "이미지 분석에 필요한 Python 패키지가 없습니다. 런처의 Python · 패키지 설치를 실행해 주세요."],
  ["runtime_load", "Python 모듈이나 실행 라이브러리를 불러오지 못했습니다."],
  ["file_missing", "이미지 분석용 파일을 찾지 못했습니다. 모델 파일을 확인해 주세요."],
  ["memory", "이미지 분석 중 메모리가 부족합니다. 다른 프로그램을 닫고 다시 시도해 주세요."],
  ["model_config", "모델 설정 또는 입력 데이터를 확인하지 못했습니다."],
  ["scores", "질병 점수 또는 판정 기준이 유효하지 않아 결과를 저장하지 않았습니다."],
  ["model_error", "모델 추론 중 오류가 발생했습니다."],
]);

function failure(code) {
  if (!failures.has(code)) code = "model_error";
  return new RequestError(503, failures.get(code) + " [RT-" + code.toUpperCase() + "]");
}

function validPngText(value) {
  return typeof value === "string" && value.length <= 1_400_000 &&
    value.startsWith("iVBORw0KGgo") && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}
const screenRegion = /^화면 (?:왼쪽|중앙|오른쪽) (?:위쪽|가운데|아래쪽)$/u;

function validBoxes(boxes) {
  return Array.isArray(boxes) && boxes.length <= 2 && boxes.every(b =>
    b && [b.x,b.y,b.w,b.h].every(Number.isInteger) && b.x >= 0 && b.y >= 0 &&
    b.w > 0 && b.h > 0 && b.x + b.w <= 518 && b.y + b.h <= 518 && screenRegion.test(b.region));
}

export function validLayers(data) {
  const layers = data.camLayers;
  if (layers === undefined) return true; 
  if (!Array.isArray(layers) || layers.length > findings.length ||
      Boolean(data.gradcam) !== Boolean(layers.length) ||
      (layers.length > 0 && (data.camStatus !== "SHOW" || !layers.some(l => l?.label === data.camTarget)))) return false;
  const seen = new Set();
  for (const layer of layers) {
    const i = findings.findIndex(f => f.label === layer?.label);
    if (i < 0 || seen.has(i) ||
        data.probabilities[i] < findings[i].ensembleThreshold ||
        !screenRegion.test(layer.region) || !validBoxes(layer.boxes) ||
        (layers.length > 1 ? !validPngText(layer.png) : layer.png !== "")) return false;
    seen.add(i);
  }
  return true;
}

function validReviews(data) {
  if (!Array.isArray(data.camReview) || !data.camReview.length ||
      !Array.isArray(data.camLayers) || data.camReview.length + data.camLayers.length > findings.length ||
      !validPngText(data.camReviewBase) ||
      (data.camLayers.length ? data.camStatus !== "SHOW" : !["REVIEW","FOLLOWUP"].includes(data.camStatus))) return false;
  const used = new Set(data.camLayers.map(l => l.label));
  let hasHeldMap = false;
  for (const review of data.camReview) {
    const i = findings.findIndex(f => f.label === review?.label);
    if (i < 0 || used.has(review.label) ||
        !validBoxes(review.boxes) || !review.boxes.length) return false;
    const below = data.probabilities[i] < findings[i].ensembleThreshold;
    if (below && review.label !== data.followupTarget) return false;
    const reason = review.reason ?? "REVIEW"; 
    if (reason === "REVIEW") hasHeldMap = true;
    else if (reason !== "FOLLOWUP" || !below) return false;
    used.add(review.label);
  }
  return data.camLayers.length > 0 || data.camStatus === (hasHeldMap ? "REVIEW" : "FOLLOWUP");
}

export function readAnalysis(data) {
  if (!data || typeof data !== "object") throw failure("protocol");
  if (data.error === "invalid_image") {
    throw new RequestError(400, "유효한 단일 PNG 또는 JPEG 이미지를 선택해 주세요. (최대 2,000만 픽셀)");
  }
  if (data.error) throw failure(data.error);
  const { probabilities, thresholds, followupTarget } = data;
  if (!Array.isArray(probabilities) || probabilities.length !== findings.length ||
      !probabilities.every(p => Number.isFinite(p) && p >= 0 && p <= 1) ||
      !Array.isArray(thresholds) || thresholds.length !== findings.length ||
      !thresholds.every(p => Number.isFinite(p) && p > 0 && p < 1) ||
      (followupTarget != null && !findings.some(f => f.label === followupTarget))) throw failure("scores");

  if ((data.gradcam === "" || validPngText(data.gradcam)) &&
      ["SHOW", "HIDE", "REVIEW", "FOLLOWUP"].includes(data.camStatus) && validLayers(data)) {
    if (data.camReview === undefined && data.camReviewBase === undefined) return data;
    if (validReviews(data)) return data;
    return { ...data, camReview: [], camReviewBase: "", camIssue: "CAM_VALIDATION_FAILED" };
  }

  return { probabilities, thresholds, followupTarget, source: data.source, gradcam: "",
    camStatus: "HIDE", camTarget: null, camRegion: "", camLayers: [], camReason: "CAM_VALIDATION_FAILED", camIssue: "CAM_VALIDATION_FAILED" };
}

export function createModelClient(python) {
  let worker;
  let pending;

  function settle(error, result) {
    const job = pending;
    if (!job) return;
    pending = undefined;
    clearTimeout(job.timer);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function stop(code = "exit") {
    const child = worker;
    worker = undefined;
    if (child) child.kill();
    if (pending) settle(failure(code));
  }

  function start() {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => {
      return !/^(DB_|AUTH_|DATA_|RAYTALK_CONTROL)/i.test(name);
    }));
    const child = spawn(python, ["-I", "-X", "utf8", script], {
      env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    worker = child;
    function failed(code) {
      if (worker === child) stop(code);
    }
    child.on("error", () => failed("start"));
    child.on("close", () => failed("exit"));
    child.stdin.on("error", () => failed("exit"));
    child.stdout.on("error", () => failed("exit"));
    reader.on("error", () => failed("exit"));
    reader.on("line", line => {
      if (worker !== child || !pending) return;
      try {
        const result = readAnalysis(JSON.parse(line));
        settle(null, result);
      } catch (error) {
        if (error instanceof RequestError) settle(error);
        else failed("protocol");
      }
    });
  }

  function analyze(image, question = "") {
    if (pending) throw new RequestError(429, "다른 이미지 분석이 진행 중입니다. 잠시 후 다시 시도해 주세요.", 5);
    if (!worker) start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop("timeout"), timeLimit);
      pending = { resolve, reject, timer };
      try {
        worker.stdin.write(JSON.stringify({ image: image.toString("base64"), question, reviewBoxes: true, followupBoxes: true }) + "\n");
      } catch {
        stop("exit");
      }
    });
  }

  return { analyze, stop };
}
