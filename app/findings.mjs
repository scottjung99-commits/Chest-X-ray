import { readFileSync } from "node:fs";

const calibration = JSON.parse(readFileSync(new URL("./model/calibration_thresholds_full4_70_30.json", import.meta.url), "utf8"));

export const findings = [
  { label: "Atelectasis", korean: "무기폐", column: "atelectasis", threshold: 0.25 },
  { label: "Cardiomegaly", korean: "심비대", column: "cardiomegaly", threshold: 0.25 },
  { label: "Consolidation", korean: "폐경화", column: "consolidation", threshold: 0.25 },
  { label: "Edema", korean: "폐부종", column: "edema", threshold: 0.30 },
  { label: "Pleural Effusion", korean: "흉수", column: "pleural_effusion", threshold: 0.30 },
  { label: "Pneumothorax", korean: "기흉", column: "pneumothorax", threshold: 0.15 },
].map((finding, index) => {
  const ensembleThreshold = calibration.per_disease[finding.label]?.threshold;
  if (calibration.labels[index] !== finding.label || !(ensembleThreshold > 0 && ensembleThreshold < 1)) {
    throw new Error("앙상블 보정 설정의 질환 순서 또는 판정 기준이 올바르지 않습니다.");
  }
  return { ...finding, ensembleThreshold };
});
