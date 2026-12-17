import { packGradcams, gradcamFrame } from "./gradcam-store.mjs";
import { randomBytes } from "node:crypto";
import express from "express";
import multer from "multer";
import { RequestError, enforceRateLimit, inTransaction, requireJson, sameOrigin } from "./auth.mjs";
import { findings } from "./findings.mjs";
import { applyFollowup, chooseTarget, mentionedFindings, publicFollowup } from "./followup.mjs";
import { buildAnswer, followupPayload, safeStoredAnswer } from "./answer-format.mjs";
import { languageFailure } from "./ollama.mjs";

const ageBands = ["0-19", "20-39", "40-59", "60-79", "80+", "unknown"];
const genders = ["female", "male"];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 6, parts: 8, fieldSize: 4096, fieldNameSize: 32 },
}).single("image");
const findingColumns = findings.map(({ column }) => column).join(", ") + ", estimated_diseases";
const recordColumns = `seq, request_id, patient_name, patient_number, gender, age_band, model_context, gradcam_ref IS NOT NULL AS has_gradcam,
  ${findingColumns},
  DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS analyzed_at`;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const draftLifetime = 30 * 60 * 1000;
const maxDrafts = 32;

function normalizedText(value) {
  return typeof value === "string" ? value.trim().normalize("NFC") : "";
}

function patientName(value) {
  const name = normalizedText(value);
  return name.length >= 1 && name.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(name) ? name : null;
}

function patientNumber(value) {
  const number = normalizedText(value);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(number) ? number.toUpperCase() : null;
}

function parsePatient(body) {
  const { patientName: name, patientNumber: number, gender, ageBand, requestId } = body;
  const normalizedName = patientName(name);
  const normalizedNumber = patientNumber(number);
  if (!normalizedName || !normalizedNumber || !genders.includes(gender) ||
      !ageBands.includes(ageBand) || typeof requestId !== "string" || !idPattern.test(requestId)) {
    throw new RequestError(400, "환자 이름·번호·성별·연령대를 확인해 주세요.");
  }
  return { name: normalizedName, number: normalizedNumber, gender, ageBand, requestId };
}

export function createRecordsRouter(pool, config, privacy, auth, model, gradcamStore, ollama, cleanupGradcams) {
  const router = express.Router();
  const sameSite = sameOrigin(config.origin);
  const json = express.json({ limit: "2kb", inflate: false });
  const questionJson = express.json({ limit: "8kb", inflate: false });
  const uploading = new Set();
  // The questionnaire and its preview stay in memory until the session completes it.
  const drafts = new Map();
  const retryingAnswers = new Set();

  function languageFields(context) {
    return { languageModel: context?.languageModel,
      languageStatus: context?.languageStatus ?? (context?.languageModel === "template" ? languageFailure() : undefined) };
  }

  function pruneDrafts() {
    const now = Date.now();
    for (const [key, draft] of drafts) {
      if (draft.expiresAt <= now && !draft.finalizing) drafts.delete(key);
    }
  }
  setInterval(pruneDrafts, 60_000).unref();

  function draftKey(req) {
    return `${req.cxrUser.id}:${req.cxrSessionHash.toString("hex")}`;
  }

  function draftFor(req, requestId) {
    pruneDrafts();
    const draft = drafts.get(draftKey(req));
    return draft?.patient.requestId === requestId ? draft : undefined;
  }

  function readModelContext(row, userId) {
    return row.model_context
      ? JSON.parse(privacy.decrypt(row.model_context, "model context", userId, row.request_id))
      : null;
  }

  function recordFindings(row, context) {
    const positives = typeof row.estimated_diseases === "string" ? JSON.parse(row.estimated_diseases) : row.estimated_diseases;
    return findings.map(({ label, korean, column, threshold }, i) => ({
      label, korean, threshold: context?.thresholds?.[i] ?? threshold, probability: row[column], estimated: positives.includes(label),
    }));
  }

  function output(row, userId) {
    const context = readModelContext(row, userId);
    return {
      id: row.request_id,
      patientName: privacy.decrypt(row.patient_name, "patient name", userId, row.request_id),
      patientNumber: privacy.decrypt(row.patient_number, "patient number", userId, row.request_id),
      gender: row.gender,
      ageBand: row.age_band,
      findings: recordFindings(row, context),
      model: context?.model ?? "DenseNet-121",
      followup: publicFollowup(context),
      analyzedAt: row.analyzed_at,
      hasGradcam: Number(row.has_gradcam) === 1,
      finalSummary: safeStoredAnswer(context?.finalSummary, answerDetails(row, context)),
      analysisQuestion: context?.question,
      ...languageFields(context),
      camStatus: context?.camStatus,
      camReason: context?.camReason,
      camTarget: context?.camTarget,
      camLayers: context?.camLayers,
      camReview: context?.camReview,
      camIssue: context?.camIssue,
      saved: true,
    };
  }

  async function findOne(userId, requestId) {
    const [[record]] = await pool.execute(
      `SELECT ${recordColumns} FROM analyses WHERE user_id = ? AND request_id = ?`,
      [userId, requestId],
    );
    return record;
  }

  function receiveImage(req, res, next) {
    if (!req.is("multipart/form-data")) {
      return next(new RequestError(415, "이미지 업로드 형식을 확인해 주세요."));
    }
    const userId = String(req.cxrUser.id);
    if (uploading.has(userId) || uploading.size >= 2) {
      return next(new RequestError(429, "다른 이미지 분석이 진행 중입니다. 잠시 후 다시 시도해 주세요.", 5));
    }
    uploading.add(userId);
    let released = false;
    function release() {
      if (released) return;
      released = true;
      uploading.delete(userId);
    }
    res.once("finish", release);
    res.once("close", release);
    upload(req, res, (error) => {
      if (error?.code === "LIMIT_FILE_SIZE") {
        return next(new RequestError(413, "이미지 파일 크기는 최대 10 MiB입니다."));
      }
      if (error) return next(new RequestError(400, "이미지 또는 입력 항목의 업로드 형식을 확인해 주세요."));
      next();
    });
  }

  async function saveAnalysis(userId, sessionHash, patient, row, gradcam, context, analyzedAt) {
    const encryptedContext = privacy.encrypt(JSON.stringify(context), "model context", userId, patient.requestId);
    const encryptedName = privacy.encrypt(patient.name, "patient name", userId, patient.requestId);
    const encryptedNumber = privacy.encrypt(patient.number, "patient number", userId, patient.requestId);
    const nameKey = privacy.index(patient.name, "patient name", userId);
    const numberKey = privacy.index(patient.number, "patient number", userId);
    const reference = gradcam?.length ? randomBytes(16) : null;
    try {
      await inTransaction(pool, async (connection) => {
        const [result] = await connection.execute(
          `INSERT INTO analyses (user_id, request_id, patient_name, patient_number, gender,
            ${findings.map((finding) => finding.column).join(", ")},
            estimated_diseases, age_band, patient_name_key, patient_number_key, gradcam_ref, model_context, created_at)
           SELECT user_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM auth_sessions WHERE token_hash = ? AND user_id = ? AND expires_at > UTC_TIMESTAMP(6)`,
          [patient.requestId, encryptedName, encryptedNumber, patient.gender, ...findings.map(({ column }) => row[column]),
            JSON.stringify(row.estimated_diseases), patient.ageBand, nameKey, numberKey, reference, encryptedContext,
            analyzedAt.slice(0, 23).replace("T", " "), sessionHash, userId],
        );
        if (!result.affectedRows) throw new RequestError(401, "로그인 시간이 만료되었습니다. 다시 로그인해 주세요.");
        // If commit later has an unknown outcome, retain the encrypted file so a committed row stays readable.
        if (reference) await gradcamStore.save(reference, userId, patient.requestId, gradcam);
      });
    } catch (error) {
      if (error.code !== "ER_DUP_ENTRY") throw error;
      const previous = await findOne(userId, patient.requestId);
      if (!previous) throw error;
      return previous;
    }
    const saved = await findOne(userId, patient.requestId);
    if (!saved) throw new RequestError(404, "분석 기록을 찾을 수 없습니다.");
    return saved;
  }

  function draftOutput(draft) {
    const { patient, context, row, analyzedAt } = draft;
    return {
      id: patient.requestId,
      patientName: patient.name,
      patientNumber: patient.number,
      gender: patient.gender,
      ageBand: patient.ageBand,
      findings: recordFindings(row, context),
      model: context.model,
      followup: publicFollowup(context),
      analyzedAt,
      hasGradcam: Boolean(draft.png?.length),
      camStatus: context.camStatus,
      camReason: context.camReason,
      camTarget: context.camTarget,
      camLayers: context.camLayers,
      camReview: context.camReview,
      camIssue: context.camIssue,
      saved: false,
    };
  }

  router.post("/analyze", sameSite, auth.requireUser, receiveImage, async (req, res) => {
    const userId = String(req.cxrUser.id);
    const patient = parsePatient(req.body ?? {});
    const question = normalizedText(req.body?.question);
    if (question.length > 1000) throw new RequestError(400, "질문은 1000자 이내로 입력해 주세요.");
    const existing = await findOne(userId, patient.requestId);
    if (existing) return res.json({ record: output(existing, userId) });
    const key = draftKey(req);
    const previous = draftFor(req, patient.requestId);
    if (drafts.get(key)?.finalizing) throw new RequestError(409, "최종 결과를 저장 중입니다.");
    if (previous) return res.json({ record: draftOutput(previous) });
    if (!req.file?.buffer?.length) throw new RequestError(400, "흉부 X-ray 이미지를 선택해 주세요.");
    await enforceRateLimit(pool, config.rateSecret, "analysis-account", userId, 15, 900);
    const result = await model.analyze(req.file.buffer, question);
    const { probabilities, gradcam, camReviewBase = "" } = result;
    const overview = gradcam || camReviewBase;
    req.file.buffer = undefined;
    if (res.destroyed) return;
    if (drafts.get(key)?.finalizing) throw new RequestError(409, "이전 분석의 최종 결과를 저장 중입니다.");
    const analyzedAt = new Date().toISOString();
    const context = {
      model: "CheXpert_1125 · CXformer 70% + DenseNet 30%",
      source: "CheXpert_1125", question,
      camTarget: result.camTarget, camStatus: result.camStatus, camReason: result.camReason, camRegion: result.camRegion,
      // Only small structured metadata goes into the encrypted SQL context.
      camLayers: result.camLayers?.map(({ label, region, boxes, boxMode }) => ({ label, region, boxes, boxMode })),
      camReview: result.camReview?.map(({ label, boxes, reason, boxMode }) => ({ label, boxes, reason, boxMode })),
      camIssue: result.camIssue,
      thresholds: result.thresholds,
      target: result.followupTarget,
      answers: [],
    };
    const scored = findings.map((finding, i) => ({ ...finding, probability: probabilities[i] }));
    const row = {
      ...Object.fromEntries(scored.map(({ column, probability }) => [column, probability])),
      estimated_diseases: scored.filter(({ probability, ensembleThreshold }) => probability >= ensembleThreshold)
        .sort((a, b) => b.probability - a.probability).map(({ label }) => label),
      has_gradcam: overview ? 1 : 0,
    };
    // Append a single encrypted background for all yellow boxes. With no
    // SHOW map it is already the overview, so no extra frame is necessary.
    const frames = (result.camLayers ?? []).filter(layer => layer.png).map(layer => Buffer.from(layer.png, "base64"));
    if (gradcam && camReviewBase) frames.push(Buffer.from(camReviewBase, "base64"));
    const png = packGradcams(Buffer.from(overview, "base64"), frames);
    if (publicFollowup(context)?.next) {
      pruneDrafts();
      if (!drafts.has(key) && drafts.size >= maxDrafts) throw new RequestError(503, "진행 중인 추가 질문이 많습니다. 잠시 후 다시 시도해 주세요.");
      const draft = { patient, row, context, png, analyzedAt, expiresAt: Date.now() + draftLifetime };
      drafts.set(key, draft);
      return res.json({ record: draftOutput(draft) });
    }
    drafts.delete(key);
    context.finalSummary = await finalAnswer(row, context);
    const saved = await saveAnalysis(userId, req.cxrSessionHash, patient, row, png, context, analyzedAt);
    res.status(201).json({ record: output(saved, userId) });
  });

  function recordId(req) {
    if (!idPattern.test(req.params.id)) throw new RequestError(404, "분석 기록을 찾을 수 없습니다.");
    return req.params.id;
  }

  async function lockOwnedRecord(connection, req) {
    const userId = String(req.cxrUser.id);
    const requestId = recordId(req);
    const [[row]] = await connection.execute(
      `SELECT ${recordColumns}, gradcam_ref FROM analyses WHERE user_id = ? AND request_id = ? FOR UPDATE`,
      [userId, requestId],
    );
    if (!row) throw new RequestError(404, "분석 기록을 찾을 수 없습니다.");
    return { userId, requestId, row };
  }

  router.post("/:id/followup", sameSite, requireJson, auth.requireUser, json, async (req, res) => {
    const requestId = recordId(req);
    const draft = draftFor(req, requestId);
    const invalidAnswer = () => new RequestError(409, "진행 중인 추가 질문과 일치하지 않습니다. 기록을 다시 열어 주세요.");
    if (draft) {
      if (draft.finalizing) throw new RequestError(409, "최종 결과를 저장 중입니다.");
      const context = structuredClone(draft.context);
      if (!applyFollowup(context, req.body)) {
        throw new RequestError(409, "진행 중인 추가 질문과 일치하지 않습니다. 분석 실행을 눌러 다시 불러와 주세요.");
      }
      const followup = publicFollowup(context);
      draft.expiresAt = Date.now() + draftLifetime;
      if (followup.next) {
        draft.context = context;
        return res.json({ followup, saved: false });
      }

      const userId = String(req.cxrUser.id);
      draft.finalizing = true;
      try {
        context.finalSummary = await finalAnswer(draft.row, context);
        const row = await saveAnalysis(userId, req.cxrSessionHash, draft.patient, draft.row, draft.png, context, draft.analyzedAt);
        drafts.delete(draftKey(req));
        const record = output(row, userId);
        return res.json({ followup: record.followup, record, saved: true });
      } finally {
        draft.finalizing = false;
      }
    }

    // Earlier versions stored the analysis before its questionnaire finished.
    const result = await inTransaction(pool, async (connection) => {
      const { userId, requestId, row } = await lockOwnedRecord(connection, req);
      const context = readModelContext(row, userId);
      if (!applyFollowup(context, req.body)) {
        if (context?.finalSummary) {
          const last = context.answers.at(-1);
          const retriedFinish = req.body?.finish === true && context.finished;
          const retriedAnswer = last && req.body?.qid === last.qid && req.body?.answer === last.answer;
          if (retriedFinish || retriedAnswer) {
            const record = output(row, userId);
            return { followup: record.followup, record, saved: true };
          }
        }
        throw invalidAnswer();
      }
      const followup = publicFollowup(context);
      if (!followup.next) context.finalSummary = await finalAnswer(row, context);
      row.model_context = privacy.encrypt(JSON.stringify(context), "model context", userId, requestId);
      await connection.execute(
        "UPDATE analyses SET model_context = ? WHERE user_id = ? AND request_id = ?",
        [row.model_context, userId, requestId],
      );
      return { followup, saved: true, record: followup.next ? undefined : output(row, userId) };
    });
    res.json(result);
  });

  router.delete("/:id/draft", sameSite, auth.requireUser, (req, res) => {
    const draft = draftFor(req, recordId(req));
    if (draft?.finalizing) throw new RequestError(409, "최종 결과를 저장 중입니다.");
    if (draft) drafts.delete(draftKey(req));
    res.status(204).end();
  });

  router.delete("/:id", sameSite, auth.requireUser, async (req, res) => {
    await inTransaction(pool, async (connection) => {
      const { userId, requestId, row } = await lockOwnedRecord(connection, req);
      if (row.gradcam_ref) {
        await connection.execute("INSERT INTO gradcam_cleanup (gradcam_ref) VALUES (?)", [row.gradcam_ref]);
      }
      await connection.execute("DELETE FROM analyses WHERE user_id = ? AND request_id = ?", [userId, requestId]);
    });
    void cleanupGradcams();
    res.status(204).end();
  });

  function answerDetails(row, modelContext, question) {
    question ||= modelContext?.question || "";
    const resultFindings = recordFindings(row, modelContext);
    const positives = resultFindings.filter(({ estimated }) => estimated).sort((a, b) => b.probability - a.probability);
    const mentioned = new Set(mentionedFindings(question).map(({ label }) => label));
    const showThresholds = /(?:판정\s*기준(?:값)?|임계값|threshold)(?:은|는|이|가|을|를)?\s*(?:몇|얼마|수치|숫자|값|알려|보여|\?|$)/iu.test(question);
    const allScores = showThresholds || /(?:전체|모든|여섯|6\s*개|소견별|질환별|항목별).*(?:점수|확률|결과)/u.test(question);
    const scope = mentioned.size ? "named" : allScores ? "all" : "overview";
    const selected = scope === "named" ? resultFindings.filter(({ label }) => mentioned.has(label))
      : scope === "all" ? resultFindings : positives;
    const followup = publicFollowup(modelContext);
    const available = modelContext?.camLayers;
    const relevant = (available ?? []).filter(layer => positives.some(p => p.label === layer.label) &&
      (!mentioned.size || mentioned.has(layer.label)));
    const active = relevant.find(layer => layer.label === modelContext?.camTarget) ?? relevant[0];
    const camLabel = active?.label ?? (available ? null : modelContext?.camTarget);
    // Yellow boxes only mark audit flags. Never describe them as accepted heatmaps.
    const hasMap = available ? Boolean(active) : (!camLabel || !mentioned.size || mentioned.has(camLabel));
    return {
      question,
      allFindings: resultFindings,
      followupTargetLabel: modelContext?.target,
      camStatus: modelContext?.camReview?.length && !active ? undefined : modelContext?.camStatus,
      camRegion: active?.region ?? modelContext?.camRegion,
      scope,
      selected,
      positiveCount: positives.length,
      showThresholds,
      followup,
      recordedAnswers: modelContext?.answers ?? [],
      hasGradcam: Number(row.has_gradcam) === 1 && hasMap,
      gradcamTarget: camLabel ? resultFindings.find(f => f.label === camLabel) : resultFindings.reduce((a, b) => a.probability >= b.probability ? a : b),
    };
  }

  async function finalAnswer(row, context) {
    const details = answerDetails(row, context, context.question || "");
    const payload = followupPayload(details);
    let followupLanguage;
    if (payload) {
      try {
        const result = await ollama.summarize(payload);
        followupLanguage = result.answer;
        context.languageModel = result.model;
        context.languageStatus = { status: "ok", retryable: false };
      } catch (error) {
        context.languageModel = "template";
        context.languageStatus = languageFailure(error);
        console.warn("[RayTalk LLM] " + context.languageStatus.code);
      }
    }
    return buildAnswer({ ...details, followupLanguage });
  }

  router.post("/:id/answer", sameSite, requireJson, auth.requireUser, questionJson, async (req, res) => {
    const id = recordId(req);
    const question = normalizedText(req.body?.question);
    const retry = req.body?.retry === true;
    if ((!question && !retry) || question.length > 1000) throw new RequestError(400, "질문은 1~1000자로 입력해 주세요.");
    const userId = String(req.cxrUser.id);
    const row = await findOne(userId, id);
    if (!row) throw new RequestError(404, "질문할 분석 기록을 찾을 수 없습니다.");
    let storedContext = readModelContext(row, userId);
    if (storedContext?.finalSummary && question === (storedContext.question || "")) {
      if (retry && storedContext.languageModel === "template" && !publicFollowup(storedContext)?.next) {
        const retryKey = userId + ":" + id;
        if (retryingAnswers.has(retryKey)) throw new RequestError(429, "이 기록의 답변을 다시 작성 중입니다.");
        retryingAnswers.add(retryKey);
        try {
          storedContext.finalSummary = await finalAnswer(row, storedContext);
          const encrypted = privacy.encrypt(JSON.stringify(storedContext), "model context", userId, id);
          const [updated] = await pool.execute(
            "UPDATE analyses SET model_context = ? WHERE user_id = ? AND request_id = ? AND model_context = ?",
            [encrypted, userId, id, row.model_context],
          );
          if (!updated.affectedRows) {
            const current = await findOne(userId, id);
            if (!current) throw new RequestError(404, "분석 기록을 찾을 수 없습니다.");
            storedContext = readModelContext(current, userId);
          }
        } finally { retryingAnswers.delete(retryKey); }
      }
      return res.json({ answer: safeStoredAnswer(storedContext.finalSummary, answerDetails(row, storedContext)), ...languageFields(storedContext) });
    }
    if (!question) throw new RequestError(400, "질문은 1~1000자로 입력해 주세요.");
    const answerContext = answerDetails(row, storedContext, question);
    const { scope, selected } = answerContext;
    const wantsExplanation = scope !== "all" && selected.length > 0 && /무슨\s*뜻|어떤\s*의미|무엇을\s*의미|(?:무엇|뭐)(?:인가요|예요|에요)|왜|이유|원리|차이|설명(?:해|하)/u.test(question);

    if (!wantsExplanation) return res.json({ answer: buildAnswer(answerContext) });

    if (res.destroyed) return;
    const cancel = new AbortController();
    const disconnected = () => cancel.abort();
    res.once("close", disconnected);
    try {
      const result = await ollama.answer(question, {
        findings: selected.map(({ korean }) => korean),
      }, cancel.signal);
      if (!cancel.signal.aborted) {
        const explanation = result.answer.replace(/^\s*[-+*]+\s+/gm, "").replace(/\*/g, "").trim();
        res.json({ answer: buildAnswer({ ...answerContext, explanation }), model: result.model,
          languageModel: result.model, languageStatus: { status: "ok", retryable: false } });
      }
    } catch (error) {
      if (!cancel.signal.aborted) {
        const status = languageFailure(error);
        console.warn("[RayTalk LLM] " + status.code);
        res.json({ answer: buildAnswer(answerContext), languageModel: "template", languageStatus: status });
      }
    } finally {
      res.off("close", disconnected);
    }
  });

  router.get("/:id/gradcam", auth.requireUser, async (req, res) => {
    const userId = String(req.cxrUser.id);
    const requestId = req.params.id;
    const notFound = () => new RequestError(404, "저장된 Grad-CAM 이미지를 찾을 수 없습니다.");
    if (!idPattern.test(requestId)) throw notFound();
    const layer = req.query.layer ?? "0";
    if (typeof layer !== "string" || !/^[0-6]$/.test(layer)) throw notFound();
    let png = draftFor(req, requestId)?.png;
    if (!png?.length) {
      const [[row]] = await pool.execute(
        "SELECT gradcam_ref FROM analyses WHERE user_id = ? AND request_id = ? AND gradcam_ref IS NOT NULL",
        [userId, requestId],
      );
      if (row) png = await gradcamStore.read(row.gradcam_ref, userId, requestId);
    }
    png = gradcamFrame(png, Number(layer));
    if (!png?.length) throw notFound();
    res.set("Cross-Origin-Resource-Policy", "same-origin").type("image/png").send(png);
  });

  router.post("/search", sameSite, requireJson, auth.requireUser, json, async (req, res) => {
    const userId = String(req.cxrUser.id);
    const { field = "number", query = "", cursor = null } = req.body ?? {};
    if (!["name", "number"].includes(field) || typeof query !== "string" ||
        (cursor !== null && (typeof cursor !== "string" || !/^[0-9]{1,20}$/.test(cursor)))) {
      throw new RequestError(400, "검색 조건을 확인해 주세요.");
    }
    const where = ["user_id = ?"];
    const params = [userId];
    if (query.trim()) {
      const value = field === "name" ? patientName(query) : patientNumber(query);
      if (!value) throw new RequestError(400, "환자 이름 또는 환자 번호를 확인해 주세요.");
      where.push(field === "name" ? "patient_name_key = ?" : "patient_number_key = ?");
      params.push(privacy.index(value, field === "name" ? "patient name" : "patient number", userId));
    }
    if (cursor) {
      where.push("seq < ?");
      params.push(cursor);
    }
    const [rows] = await pool.execute(
      `SELECT ${recordColumns} FROM analyses WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT 21`, params,
    );
    res.json({
      records: rows.slice(0, 20).map((row) => output(row, userId)),
      nextCursor: rows.length > 20 ? String(rows[19].seq) : null,
    });
  });

  router.get("/stats", auth.requireUser, async (req, res) => {
    const counts = findings.map(({ column }) =>
      `COUNT(DISTINCT CASE WHEN JSON_CONTAINS(estimated_diseases, JSON_QUOTE(?))
                            THEN patient_number_key END) AS ${column}`,
    );
    const [rows] = await pool.execute(
      `SELECT age_band, COUNT(DISTINCT patient_number_key) AS patients, ${counts.join(", ")}
       FROM analyses WHERE user_id = ? GROUP BY age_band`,
      [...findings.map(({ label }) => label), String(req.cxrUser.id)],
    );
    const groups = ageBands.map((ageBand) => {
      const row = rows.find((entry) => entry.age_band === ageBand);
      return {
        ageBand,
        patients: Number(row?.patients ?? 0),
        findings: findings.map(({ label, korean, column }) => ({ label, korean, count: Number(row?.[column] ?? 0) })),
      };
    });
    res.json({ groups });
  });

  return router;
}
