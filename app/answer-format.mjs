import { readFileSync } from "node:fs";
import { findings } from "./findings.mjs";
const { FOLLOWUP_MEANING, RADIOLOGY_BACKGROUND } = JSON.parse(readFileSync(new URL("./model-answer-text.json", import.meta.url), "utf8"));
const { QUESTIONS, EVIDENCE_Q_SHORT } = JSON.parse(readFileSync(new URL("./model/followup-questions.json", import.meta.url), "utf8"));
const qdb = new Map(QUESTIONS.map(q => [q.qid, q]));

export function safeCamRegion(value) {
  return typeof value === "string" && /^화면 (?:왼쪽|중앙|오른쪽) (?:위쪽|가운데|아래쪽)$/u.test(value)
    ? value : "일부 영상 영역";
}

export function safeStoredAnswer(value, context) {
  if (typeof value !== "string") return value;
  if (context && /^\[영상 분석 결과\][\s\S]*?\[추가 질문 종합\]/u.test(value)) {
    value = value.replace(/^\[영상 분석 결과\][\s\S]*?(?=\[추가 질문 종합\])/u,
      imageAnalysis(context).join("\n\n") + "\n\n");
  }
  return value.replace(/(CXformer Grad-CAM에서 )([^\n]*?)(이 강조됩니다\.)/gu,
    (_match, prefix, region, suffix) => prefix + safeCamRegion(region.trim()) + suffix);
}

function imageAnalysis({ scope, selected = [], allFindings = selected, recordedAnswers = [] }) {
  const lines = ["[영상 분석 결과]"];
  const score = f => (Number(f.probability) * 100).toFixed(1) + "%";
  const includeScores = !recordedAnswers.length;
  const scoped = scope === "named" || scope === "all";
  const shown = scoped ? selected : allFindings.filter(f => f.estimated)
    .sort((a, b) => Number(b.probability) - Number(a.probability));
  if (scoped && shown.length) {
    lines.push("질문하신 항목을 분석한 결과, " + shown.map(f => includeScores
      ? `${f.korean} 모델 점수는 ${score(f)}로 판단 기준 ${f.estimated ? "이상" : "미만"}입니다`
      : `${f.korean} 소견은 모델 판정 기준 ${f.estimated ? "이상" : "미만"}입니다`).join(", ") + ".");
  } else if (shown.length) {
    lines.push("영상에서 분류 기준을 넘은 소견: " + shown.map(f => includeScores ? `${f.korean}(${score(f)})` : f.korean).join(", ") + ".");
  } else {
    lines.push("여섯 가지 대상 소견은 모두 모델 판정 기준 미만이었습니다. 이것만으로 정상 X-ray라고 단정할 수 없습니다.");
  }
  if (shown.length) lines.push(shown.map(f => RADIOLOGY_BACKGROUND[f.label]).filter(Boolean).join(" "));
  return lines.filter(Boolean);
}

export function followupSummary(followup, recordedAnswers = []) {
  if (!recordedAnswers.length) return "";
  const names = answer => recordedAnswers.filter(r => r.answer === answer).map(r => EVIDENCE_Q_SHORT[r.qid]);
  const yes = names("yes"), no = names("no"), unknown = names("unknown"), parts = [];
  if (yes.length) parts.push(`추가 질문에서 ${yes.join(", ")}이(가) 확인됐습니다.`);
  if (no.length) parts.push(`${no.join(", ")}은(는) 없다고 답했습니다.`);
  if (unknown.length) parts.push(`${unknown.join(", ")}은(는) 확인되지 않았습니다.`);
  if (yes.length && no.length) {
    parts.push("일부 증상은 해당 질환과 관련될 수 있지만, 다른 증상은 확인되지 않아 임상 정보가 한 방향으로 일치하지는 않습니다.");
  } else if (yes.length) {
    parts.push("확인된 증상은 해당 질환을 검토할 때 참고할 수 있는 근거입니다.");
  } else if (no.length) {
    parts.push("현재 확인된 증상 정보는 해당 질환의 가능성을 추가로 뒷받침하지 않습니다.");
  } else {
    parts.push("관련 증상과 병력에 대한 정보가 부족해 추가적인 판단 근거를 확보하지 못했습니다.");
  }
  if (unknown.length) parts.push("일부 증상이나 병력은 확인되지 않아 추가 확인이 필요합니다.");
  return parts.join(" ");
}

export function followupPayload(context) {
  const target = findings.find(f => f.label === context.followupTargetLabel);
  if (!target || !context.recordedAnswers?.length) return null;
  const finding = context.allFindings.find(f => f.label === target.label);
  return { target: target.korean, image_status: finding.estimated ? "영상 소견 판정 기준 이상" : "영상 소견 판정 기준 미만",
    followup_answers: context.recordedAnswers.map(({ qid, answer }) => ({ question: qdb.get(qid).text,
      answer: { yes: "예", no: "아니요", unknown: "모름" }[answer], meaning_if_yes: FOLLOWUP_MEANING[qid][0],
      meaning_if_no: FOLLOWUP_MEANING[qid][1], limitation: qdb.get(qid).caveat })),
    unknown_count: context.recordedAnswers.filter(r => r.answer === "unknown").length };
}

export function buildAnswer({ question = "", scope, selected, allFindings = selected, positiveCount, followup, recordedAnswers = [], followupTargetLabel,
  hasGradcam, gradcamTarget, camStatus, camRegion, followupLanguage, explanation }) {
  const lines = imageAnalysis({ scope, selected, allFindings, recordedAnswers });
  if (recordedAnswers.length) {
    const target = allFindings.find(f => f.label === followupTargetLabel);
    lines.push("[추가 질문 종합]");
    if (target) lines.push(`추가 질문 대상은 ${target.korean}입니다. X-ray 영상 분석에서는 ${target.korean} ${target.estimated ? "의심 소견이 확인됐습니다." : "소견이 뚜렷하게 검출되지 않았습니다."}`);
    lines.push(followupLanguage || followupSummary(followup, recordedAnswers));
  }
  if (question.includes("폐렴")) lines.push("폐경화는 영상 소견이며, 폐렴 진단은 증상과 검사를 함께 고려해야 합니다.");
  if (/심해|심각|중증|위험한|severity/iu.test(question)) lines.push("이 모델 점수는 질환의 심각도를 측정하는 수치가 아닙니다.");
  if (/전후|이전 영상|호전|악화|변화|비교/u.test(question)) lines.push("이전 영상이 없으므로 시간에 따른 변화는 판단하지 않았습니다.");
  if (/어디|어느 쪽|위치|부위/u.test(question) && !hasGradcam) lines.push("표시 조건을 충족한 위치 시각화가 확보되지 않아 구체적인 부위를 단정하지 않습니다.");
  if (hasGradcam && gradcamTarget) lines.push(`[시각적 분석 근거]\nCXformer Grad-CAM에서 ${safeCamRegion(camRegion)}이 강조됩니다. 이는 ${gradcamTarget.korean} 예측과 관련된 모델 활성화이며 실제 병변 위치의 확정 근거는 아닙니다.`);
  else if (camStatus === "REVIEW") lines.push("Grad-CAM이 목·어깨·영상 외곽으로 치우칠 가능성이 있어 시각화를 표시하지 않았습니다.");
  if (explanation) lines.push("[추가 설명]\n" + explanation);
  lines.push("※ 연구 및 교육용 분석입니다. 임상 진단을 대신하지 않으며 증상이 지속되거나 급격히 악화되면 진료가 필요합니다.");
  return lines.filter(Boolean).join("\n\n");
}
