import { readFileSync } from "node:fs";
import { findings } from "./findings.mjs";

const { QUESTIONS, QUANT_POOLS, QUAL_POOLS, EVIDENCE_Q_SHORT, ALIASES } = JSON.parse(
  readFileSync(new URL("./model/followup-questions.json", import.meta.url), "utf8"),
);
const questions = new Map(QUESTIONS.map((question) => [question.qid, question]));
const answers = { yes: "예", no: "아니요", unknown: "모름" };
export const maxQuestions = 3;

export function mentionedFindings(question) {
  const query = question.toLowerCase();
  return findings.filter(({ label }) => ALIASES[label].some((alias) => query.includes(alias.toLowerCase())));
}

export function chooseTarget(question, probabilities) {
  const mentioned = mentionedFindings(question);
  const candidates = mentioned.length ? mentioned : findings;
  let best = null;
  let bestDistance = Infinity;
  findings.forEach((finding, i) => {
    if (!candidates.includes(finding)) return;
    const threshold = finding.ensembleThreshold;
    const distance = Math.abs(probabilities[i] - threshold);
    const margin = Math.max(0.008, 0.20 * Math.min(threshold, 1 - threshold));
    if (distance <= margin && distance < bestDistance) {
      best = finding.label;
      bestDistance = distance;
    }
  });
  return best;
}

function entropy(value) {
  const p = Math.max(1e-10, Math.min(1 - 1e-10, value));
  return -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
}

function expectedGain(prior, { se, sp }) {
  const yes = prior * se + (1 - prior) * (1 - sp);
  const no = 1 - yes;
  return Math.max(0, entropy(prior) - yes * entropy(prior * se / noOrSmall(yes)) -
    no * entropy(prior * (1 - se) / noOrSmall(no)));
}

function noOrSmall(value) {
  return Math.max(value, 1e-12);
}

function nextQuestion(context) {
  if (!context?.target || context.finished) return null;
  const quant = QUANT_POOLS[context.target] ?? [];
  const qual = QUAL_POOLS[context.target] ?? [];
  const quantBudget = Math.min(maxQuestions, qual.length ? 2 : maxQuestions, quant.length);
  const qualBudget = Math.min(maxQuestions - quantBudget, qual.length);
  if (context.answers.length >= quantBudget + qualBudget) return null;

  const used = new Set(context.answers.map(({ qid }) => qid));
  if (quant.filter((qid) => used.has(qid)).length < quantBudget) {
    const prior = 0.30; 
    return quant.filter((qid) => !used.has(qid)).map((qid) => questions.get(qid))
      .sort((a, b) => expectedGain(prior, b) - expectedGain(prior, a) || a.qid.localeCompare(b.qid))[0] ?? null;
  }
  return questions.get(qual.find((qid) => !used.has(qid))) ?? null;
}

export function publicFollowup(context) {
  if (!context?.target) return null;
  const next = nextQuestion(context);
  return {
    target: findings.find(({ label }) => label === context.target).korean,
    answers: context.answers.map(({ qid, answer }) => ({
      question: EVIDENCE_Q_SHORT[qid], answer: answers[answer],
    })),
    next: next ? { qid: next.qid, text: next.text } : null,
    limit: Math.min(maxQuestions, (QUANT_POOLS[context.target]?.length ?? 0) + (QUAL_POOLS[context.target]?.length ?? 0)),
  };
}

export function applyFollowup(context, input) {
  const next = nextQuestion(context);
  if (!next) return false;
  if (input?.finish === true) {
    context.finished = true;
  } else if (input?.qid === next.qid && typeof input.answer === "string" && Object.hasOwn(answers, input.answer)) {
    context.answers.push({ qid: next.qid, answer: input.answer });
  } else {
    return false;
  }
  return true;
}
