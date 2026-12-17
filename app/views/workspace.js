const $ = (id) => document.getElementById(id);
const analysisForm = $("analysis-form");
const imageInput = $("image-file");
const maxImageBytes = 10 * 1024 * 1024;
const imageFileMessage = "10 MB 이하의 PNG 또는 JPEG 파일을 선택해 주세요.";
const searchForm = $("search-form");
const withdrawalDialog = $("withdrawal-dialog");
const withdrawalForm = $("withdrawal-form");
const screens = [...document.querySelectorAll("[data-screen]")];
const navigation = document.querySelectorAll(".sidebar-nav a, #account-link");
const ageLabels = { "0-19": "0–19세", "20-39": "20–39세", "40-59": "40–59세", "60-79": "60–79세", "80+": "80세 이상", unknown: "미상" };
const genderLabels = { "male" : "남자", "female" : "여자" };
let profile = null;
let activePage;
let authPending = false;
let analysisRequest;
let followupRequest;
let searchPending = false;
let searchRefreshPending = false;
let pendingRecordId;
let displayedRecordId;
let displayedDraftId;
let searchFilter;
let previewUrl;
let previewVersion = 0;
let languageResult;
let languageRequest;

function message(id, value = "") {
  const element = $(id);
  element.textContent = value;
  element.hidden = !value;
}

function render() {
  if (!profile) return;
  const fragment = location.hash.slice(1);
  const page = screens.find((screen) => screen.dataset.screen === fragment)?.dataset.screen ?? "home";
  if (fragment !== page) history.replaceState(null, "", "#" + page);
  $("workspace").hidden = false;
  for (const screen of screens) screen.hidden = screen.dataset.screen !== page;
  for (const link of navigation) {
    if (link.hash === "#" + page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const heading = $(page + "-title");
  $("crumb").textContent = heading.textContent;
  $("profile-username").textContent = profile.username;
  $("profile-name").textContent = profile.name;
  document.title = heading.textContent + " | RayTalk";
  if (activePage === page) return;
  if (activePage !== undefined) {
    window.scrollTo(0, 0);
    heading.focus({ preventScroll: true });
  }
  activePage = page;
  if (page === "home") void loadRecent();
  if (page === "stats") void loadStats();
  if (page === "search") void search();
}

async function api(path, body, signal, method) {
  const options = { cache: "no-store", signal, method };
  if (body !== undefined) {
    options.method = "POST";
    if (body instanceof FormData) options.body = body;
    else {
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(body);
    }
  }
  const response = await fetch("/api/" + path, options);
  if (path === "auth/me" && response.status === 401) return null;
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.message ?? "서버에서 요청을 처리하지 못했습니다.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function clearWorkspace() {
  withdrawalDialog.close();
  withdrawalForm.reset();
  followupRequest?.abort();
  followupRequest = undefined;
  analysisForm.reset();
  searchForm.reset();
  searchFilter = undefined;
  for (const id of ["profile-username", "profile-name",
    "search-results", "stats-table", "recent-list"]) {
    const element = $(id);
    if (element instanceof HTMLTextAreaElement) element.value = "";
    else element.replaceChildren();
  }
  for (const id of ["workspace-message", "search-message", "stats-message"]) message(id);
  for (const id of ["search-more", "stats-table", "recent-list"]) $(id).hidden = true;
  $("recent-empty").hidden = false;
}

function returnToLogin() {
  profile = null;
  $("workspace").hidden = true;
  clearWorkspace();
  location.replace("/");
}

async function restoreSession() {
  if (authPending) return;
  authPending = true;
  try {
    const current = await api("auth/me");
    if (!current) return returnToLogin();
    if (profile && current.username !== profile.username) {
      clearWorkspace();
      activePage = undefined;
    }
    profile = current;
    render();
  } catch {
    returnToLogin();
  } finally {
    authPending = false;
  }
}

function reportError(error, id, expectedProfile) {
  if (profile !== expectedProfile) return;
  if (error.status === 401) returnToLogin();
  else message(id, error instanceof TypeError ? "서버에 연결할 수 없습니다." : error.message);
}

$("logout-button").addEventListener("click", async (event) => {
  if (authPending) return;
  const button = event.currentTarget;
  authPending = true;
  button.disabled = true;
  try {
    await api("auth/logout", {});
    returnToLogin();
  } catch {
    message("workspace-message", "로그아웃을 완료하지 못했습니다. 다시 시도해 주세요.");
  } finally {
    authPending = false;
    button.disabled = false;
  }
});

$("open-withdrawal").addEventListener("click", () => {
  if (!profile || authPending) return;
  message("withdrawal-message");
  withdrawalDialog.showModal();
});

$("cancel-withdrawal").addEventListener("click", () => withdrawalDialog.close());
withdrawalDialog.addEventListener("close", () => withdrawalForm.reset());
withdrawalDialog.addEventListener("cancel", (event) => {
  if (authPending) event.preventDefault();
});

withdrawalForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!profile || authPending) return;
  const expectedProfile = profile;
  const password = $("withdrawal-password");
  const confirm = $("confirm-withdrawal");
  const cancel = $("cancel-withdrawal");
  authPending = true;
  confirm.disabled = true;
  cancel.disabled = true;
  message("withdrawal-message");
  try {
    await api("auth/withdraw", { username: expectedProfile.username, password: password.value });
    returnToLogin();
  } catch (error) {
    reportError(error, "withdrawal-message", expectedProfile);
  } finally {
    password.value = "";
    confirm.disabled = false;
    cancel.disabled = false;
    authPending = false;
  }
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function percent(value) {
  return (100 * value).toFixed(1) + "%";
}

function displayDate(value) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function table(headers, rows) {
  const result = element("table", undefined, "data-table");
  const head = result.createTHead().insertRow();
  for (const label of headers) {
    const th = element("th", label);
    th.scope = "col";
    head.append(th);
  }
  const body = result.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = value;
  }
  return result;
}

function recordDescription(record) {
  return [record.patientName, record.patientNumber, genderLabels[record.gender] ?? "미상",
    ageLabels[record.ageBand] ?? "미상", displayDate(record.analyzedAt)].join(" / ");
}

function resultDetails(record) {
  const container = element("div");
  const estimated = record.findings.filter(({ estimated }) => estimated)
    .sort((left, right) => right.probability - left.probability).map(({ korean }) => korean);
  container.append(element("p", recordDescription(record), "record-info"));
  container.append(element("p", "추정 질병 : " + (estimated.join(", ") || "기준을 넘은 질병 없음"), "record-estimate"));
  const scroll = element("div", undefined, "table-scroll");
  scroll.append(table(["질병", "확률"], record.findings.map((item) =>
    [item.korean, percent(item.probability)],
  )));
  container.append(scroll);
  return container;
}

// The overlay uses the same 518×518 model crop as the server's PNG, never
// patient-side anatomy or the natural dimensions of the upload preview.
const camStyle = element("link");
camStyle.rel = "stylesheet";
camStyle.href = "/cam-viewer.css";
document.head.append(camStyle);

function camSvgNode(name, attrs, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  return node;
}

function camCaptionPosition(box, width, obstacles, tags) {
  // Prefer the closest free space along an edge. Also search a grid to keep
  // labels readable when multiple findings share the same model activation.
  const h = 34;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  function overlap(a, b) {
    return Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
      Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  }
  let best, cost = Infinity;
  function propose(x, y) {
    const r = { x: clamp(x, 8, 510 - width), y: clamp(y, 8, 510 - h), w: width, h };
    if (tags.some(t => overlap(r, {x:t.x-4, y:t.y-4, w:t.w+8, h:t.h+8}))) return;
    const cx = r.x + width / 2, cy = r.y + h / 2;
    const bx = clamp(cx, box.x, box.x + box.w), by = clamp(cy, box.y, box.y + box.h);
    const distance = Math.hypot(cx - bx, cy - by);
    const covered = obstacles.reduce((sum, b) => sum + overlap(r, b), 0);
    const touches = r.x <= box.x + box.w && r.x + r.w >= box.x &&
      r.y <= box.y + box.h && r.y + r.h >= box.y;
    const score = distance + 0.09 * covered + 0.18 * Math.abs(cx - (box.x + box.w / 2)) + (touches ? 0 : 1000);
    if (score < cost) { cost = score; best = r; }
  }
  for (const x of [box.x, box.x + (box.w - width) / 2, box.x + box.w - width]) {
    propose(x, box.y - h);
    propose(x, box.y + box.h);
  }
  for (const y of [box.y, box.y + (box.h - h) / 2, box.y + box.h - h]) {
    propose(box.x - width, y);
    propose(box.x + box.w, y);
  }
  for (let y = 8; y <= 480; y += 39) {
    for (let x = 8; x <= 510; x += 24) propose(x, y);
  }
  return best;
}

function camDrawing(layers) {
  const svg = camSvgNode("svg", { viewBox: "0 0 518 518", "aria-hidden": "true", class: "cam-marks" });
  const tags = [];
  const regions = layers.flatMap(layer => layer.boxes.map(box => ({ ...box, layer })));
  // Draw yellow borders last when the model highlights overlapping regions.
  regions.sort((a, b) => Number(a.layer.color === "review") - Number(b.layer.color === "review"));
  const labels = camSvgNode("g", {});
  for (const box of regions) {
    const { x, y, w, h, layer } = box;
    const group = camSvgNode("g", { class: "cam-color-" + layer.color });
    const coords = { x, y, width:w, height:h, rx:4, fill:"none" };
    group.append(camSvgNode("rect", { ...coords, stroke:"#071423", "stroke-width":6, opacity:.82 }),
      camSvgNode("rect", { ...coords, stroke:"currentColor", "stroke-width":3, class:"cam-box" }));
    svg.append(group);
    const tag = camCaptionPosition(box, 20 + 18 * layer.name.length, regions, tags);
    if (!tag) continue;
    tags.push(tag);
    const color = "cam-color-" + layer.color;
    const label = camSvgNode("g", { class:color, transform:"translate(" + tag.x + " " + tag.y + ")" });
    label.append(camSvgNode("rect", { width:tag.w, height:tag.h, rx:7, fill:"#09182d", "fill-opacity":.96, stroke:"currentColor", "stroke-width":2 }),
      camSvgNode("text", { x:tag.w / 2, y:23, "text-anchor":"middle", "font-size":18, "font-weight":700, fill:"currentColor" },
        layer.name));
    labels.append(label);
  }
  svg.append(labels);
  return svg;
}

function camCandidates(record) {
  const target = record.followup?.target;
  return record.findings.filter(f => f.estimated || f.korean === target || f.label === target);
}

function missingFollowupNote(record) {
  const name = record.followup?.target;
  const prefix = "추가 정보가 필요한 질병 : " + name + "\n";
  switch (record.camIssue) {
    case "CAM_ZERO":
    case "CAM_FLAT":
    case "NO_CLUSTER":
      return prefix + "이 질병의 활성 지도에서 구분되는 영역이 없어 박스를 표시하지 않았습니다.";
    case "CAM_INVALID":
    case "BOX_ERROR":
      return prefix + "이 질병의 박스 좌표를 계산하지 못했습니다. 분석 모듈을 확인해 주세요.";
    case "CAM_VALIDATION_FAILED":
    case "CAM_MISSING":
    case "CAM_TRANSFER":
      return prefix + "좌표 전달에 실패했습니다. 패치 파일을 함께 적용한 뒤 서버를 다시 시작해 주세요.";
    default:
      return prefix + "이 기록에는 박스 좌표가 없습니다. 패치 적용 후 원본 이미지로 다시 분석해 주세요.";
  }
}

function showCamViewer(record, layout) {
  const candidates = camCandidates(record);
  const target = record.followup?.target;
  const maps = record.camLayers ?? [];
  const layers = [];
  function addLayer(item, frame, held) {
    const finding = candidates.find(f => f.label === item.label);
    if (!finding || layers.some(l => l.label === item.label)) return;
    // The selected target stays on the record after completion or early exit.
    const question = finding.label === target || finding.korean === target;
    const color = question || held ? "review" : "positive";
    layers.push({ ...item, name:finding.korean, estimated:finding.estimated, frame, held, question, color });
  }
  // Stored images keep their original frame numbers even with legacy records.
  maps.forEach((layer, i) => addLayer(layer, maps.length > 1 ? i + 1 : 0, false));
  const showOverview = layers.length === maps.length;
  const reviewFrame = maps.length > 1 ? maps.length + 1 : maps.length;
  for (const item of record.camReview ?? []) {
    if (item.boxes?.length) addLayer(item, reviewFrame, item.reason !== "FOLLOWUP");
  }
  if (!layers.length) {
    layout.firstElementChild.append(element("p", target ? missingFollowupNote(record) : "저장된 소견의 위치 정보가 없습니다.", "record-info"));
    return;
  }
  function reason(layer) {
    if (layer.question && layer.held) return "추가 질문 대상, 지도 표시 보류";
    if (layer.question) return "추가 질문 대상";
    return layer.held ? "지도 표시 보류" : "지도 표시";
  }
  layout.classList.add("cam-grid");
  const figure = element("figure", undefined, "cam-viewer");
  const tools = element("div", undefined, "cam-tools");
  const check = element("input");
  check.type = "checkbox";
  check.checked = true;
  const toggle = element("label");
  toggle.append(check, "박스 표시");
  const enlarge = element("button", "크게 보기", "cam-enlarge");
  enlarge.type = "button";
  enlarge.setAttribute("aria-expanded", "false");
  enlarge.addEventListener("click", () => {
    const large = layout.classList.toggle("cam-large");
    enlarge.setAttribute("aria-expanded", String(large));
    enlarge.textContent = large ? "기본 크기" : "크게 보기";
    figure.scrollIntoView({block:"nearest"});
  });
  tools.append(element("strong", "X-ray 분석 결과"), toggle, enlarge);
  const chooser = element("div", undefined, "cam-selector");
  chooser.setAttribute("role", "group");
  chooser.setAttribute("aria-label","질병별 Grad-CAM 보기");
  const stage = element("div", undefined, "cam-stage");
  const note = element("p", "", "cam-note");
  note.setAttribute("aria-live","polite");
  const reviewNote = element("p", "", "cam-held");
  const warning = element("p", "박스는 모델이 강조한 영역을 나타내며 실제 병변의 위치나 경계를 확정하지 않습니다.", "cam-warning");
  const missingPositions = candidates.filter(f => f.label !== target && f.korean !== target && !layers.some(l => l.label === f.label));
  const missingQuestion = target && !layers.some(l => l.question && l.boxes.length);
  figure.append(tools, chooser, stage, reviewNote, note);
  if (missingQuestion) figure.append(element("p", missingFollowupNote(record), "cam-held"));
  if (missingPositions.length) figure.append(element("p", "박스 정보 없음 : " + missingPositions.map(f => f.korean).join(", "), "cam-held"));
  figure.append(warning);
  layout.append(figure);
  check.addEventListener("change", () => stage.classList.toggle("cam-clean", !check.checked));

  function choose(layer, button) {
    for (const b of chooser.children) b.setAttribute("aria-pressed", String(b === button));
    const visible = layer ? [layer] : layers;
    const img = element("img");
    const reviews = visible.filter(l => l.held);
    const question = visible.find(l => l.question);
    const names = visible.map(l => l.name + " (" + reason(l) + ")").join(", ");
    img.alt = names + " 모델 강조 영역";
    const missing = visible.filter(l => !l.question && !l.boxes.length).map(l => l.name);
    check.disabled = !visible.some(l => l.boxes.length);
    stage.replaceChildren(element("span", "지도 불러오는 중…", "cam-message"), img);
    stage.setAttribute("aria-busy", "true");
    note.textContent = "";
    reviewNote.textContent = "";
    img.onload = () => {
      if (img.parentNode !== stage) return;
      stage.setAttribute("aria-busy", "false");
      stage.querySelector(".cam-message")?.remove();
      stage.append(camDrawing(visible));
      reviewNote.textContent = [
        question && !missingQuestion ? "추가 정보가 필요한 질병 : " + question.name : "",
        reviews.length ? "박스 표시 보류 : " + reviews.map(l => l.name).join(", ") : ""
      ].filter(Boolean).join("\n");
      note.textContent = [
        visible.some(l => l.boxMode === "EDGE") ? "노란 박스에 영상 가장자리의 활성 영역이 포함됩니다." : "",
        visible.some(l => l.boxMode === "HOTSPOT") ? "노란 박스는 해당 질병의 Grad-CAM에서 활성도가 특히 높은 영역을 표시합니다." : "",
        !layer && maps.length > 1 ? "X-ray 분석 결과에서는 양성 및 추가 정보가 필요한 질병의 위치 박스가 표시됩니다." : "",
        missing.length ? "박스 생략 : " + missing.join(", ") + " (뚜렷한 영역 구분 어려움)" : ""
      ].filter(Boolean).join(" ");
    };
    img.onerror = () => {
      if (img.parentNode !== stage) return;
      stage.setAttribute("aria-busy", "false");
      stage.replaceChildren(element("span", "지도를 불러오지 못했습니다.", "cam-message"));
    };
    img.src = "/api/records/" + encodeURIComponent(record.id) + "/gradcam" + (layer?.frame ? "?layer=" + layer.frame : "");
  }
  const hasOverview = showOverview && layers.length > 1;
  for (const layer of hasOverview ? [null, ...layers] : layers) {
    const button = element("button", undefined, "cam-select");
    button.type = "button";
    if (layer) {
      button.title = reason(layer) + (layer.color === "review" ? " : 노란색" : " : 초록색");
      button.append(element("span", "", "cam-swatch cam-color-" + layer.color));
    }
    button.append(layer?.name ?? "전체");
    button.addEventListener("click", () => choose(layer, button));
    chooser.append(button);
  }
  choose(hasOverview ? null : layers[0], chooser.firstElementChild);
}

function recordWithGradcam(record, disclosure) {
  const layout = element("div", undefined, record.hasGradcam ? "result-grid" : undefined);
  layout.append(resultDetails(record));
  if (!record.hasGradcam) {
    const target = record.followup?.target;
    const status = target ? missingFollowupNote(record) :
      record.camStatus === "REVIEW" ? "Grad-CAM이 영상 외곽으로 치우칠 가능성이 있어 표시하지 않았습니다." : "이번 분석에서는 표시 조건을 충족한 Grad-CAM이 없습니다.";
    layout.firstElementChild.append(element("p", status, "record-info"));
    return layout;
  }

  function loadImage() {
    if (disclosure && !disclosure.open) return;
    disclosure?.removeEventListener("toggle", loadImage);
    if (record.camLayers?.length || record.camReview?.length) return showCamViewer(record, layout);
    const figure = element("figure");
    const image = element("img");
    const target = record.findings.find(finding => finding.label === record.camTarget) || record.findings.reduce((left, right) => left.probability >= right.probability ? left : right);
    const caption = element("figcaption");
    image.alt = target.korean + " Grad-CAM 강조 영역";
    image.addEventListener("error", () => {
      image.remove();
      caption.textContent = "저장된 Grad-CAM을 불러오지 못했습니다.";
    }, { once: true });
    figure.append(image, caption);
    layout.append(figure);
    image.src = "/api/records/" + encodeURIComponent(record.id) + "/gradcam";
  }

  if (disclosure) disclosure.addEventListener("toggle", loadImage);
  else loadImage();
  return layout;
}

function followupPanel(record, onComplete) {
  const panel = element("section", undefined, "analysis-answer");
  const owner = profile;
  async function submit(input, group, status) {
    const pending = onComplete ? new AbortController() : null;
    if (pending) {
      followupRequest = pending;
      setAnalysisBusy(true);
      analysisForm.querySelector('button[type="reset"]').disabled = true;
    }
    for (const button of group.children) button.disabled = true;
    try {
      const result = await api("records/" + encodeURIComponent(record.id) + "/followup", input, pending?.signal);
      if (profile !== owner || !panel.isConnected) return;
      record.followup = result.followup;
      if (result.record) Object.assign(record, result.record);
      renderQuestions();
      panel.querySelector("h3")?.focus({ preventScroll: true });
      if (!result.followup.next) onComplete?.();
    } catch (error) {
      if (profile !== owner || !panel.isConnected) return;
      if (error.status === 401) returnToLogin();
      else if (error.status === 404 && record.saved === false) status.textContent = "임시 분석을 찾을 수 없습니다. 분석 실행을 다시 눌러 주세요.";
      else status.textContent = error.message;
    } finally {
      for (const button of group.children) button.disabled = false;
      if (pending && followupRequest === pending) {
        followupRequest = undefined;
        analysisForm.querySelector('button[type="reset"]').disabled = false;
        setAnalysisBusy(false);
      }
    }
  }
  function renderQuestions() {
    const state = record.followup;
    if (!state) return;
    const title = element("h3", "추가 질문 : " + state.target);
    title.tabIndex = -1;
    panel.replaceChildren(title);
    for (const item of state.answers) {
      panel.append(element("p", item.question + " : " + item.answer, "record-info"));
    }
    if (!state.next) {
      panel.append(element("p", record.finalSummary ? "최종 결과가 저장되었습니다." : "추가 질문이 종료되었습니다.", "file-message"));
      if (!onComplete && record.finalSummary) panel.append(element("p", record.finalSummary, "language-answer"));
      return;
    }
    const { qid, text } = state.next;
    panel.append(element("p", `${state.answers.length + 1}/${state.limit} : ${text}`));
    panel.append(element("p", "증상과 병력을 확인하는 참고 질문입니다.", "file-message"));
    const group = element("div", undefined, "form-actions");
    const status = element("p", "", "inline-message");
    status.setAttribute("role", "status");
    for (const [answer, label] of [["yes","예"], ["no","아니요"], ["unknown","모름"], ["finish","질문 종료"]]) {
      const button = element("button", label, "button secondary");
      button.type = "button";
      button.addEventListener("click", () => {
        status.textContent = "응답을 처리하고 있습니다…";
        void submit(answer === "finish" ? { finish: true } : { qid, answer }, group, status);
      });
      group.append(button);
    }
    panel.append(group, status);
  }
  renderQuestions();
  return panel;
}

function clearImagePreview() {
  previewVersion++;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  $("upload-preview").replaceChildren();
  $("upload-preview").hidden = true;
  message("upload-preview-message");
}

async function showImagePreview() {
  clearImagePreview();
  const file = imageInput.files[0];
  if (!file) return;
  if (!file.size || file.size > maxImageBytes) {
    message("upload-preview-message", imageFileMessage);
    return;
  }
  const version = previewVersion;
  let bytes;
  try {
    bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  } catch {
    if (previewVersion === version) message("upload-preview-message", "선택한 이미지를 읽지 못했습니다.");
    return;
  }
  if (previewVersion !== version) return;

  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!png && !jpeg) {
    message("upload-preview-message", imageFileMessage);
    return;
  }

  const mime = png ? "image/png" : "image/jpeg";
  const url = URL.createObjectURL(file.type === mime ? file : file.slice(0, file.size, mime));
  previewUrl = url;
  const image = element("img");
  image.alt = "선택한 흉부 X-ray 원본 미리보기";
  image.addEventListener("error", () => {
    if (previewUrl !== url) return;
    clearImagePreview();
    message("upload-preview-message", "이미지 미리보기를 표시하지 못했습니다.");
  }, { once: true });
  $("upload-preview").replaceChildren(image, element("figcaption", "원본 미리보기 : " + file.name));
  $("upload-preview").hidden = false;
  image.src = url;
}

function resetLanguageResult() {
  languageRequest?.abort();
  languageRequest = undefined;
  languageResult = undefined;
  $("language-result").hidden = true;
  $("retry-language").hidden = true;
  $("submitted-question").textContent = "";
  message("language-answer");
  message("language-message");
}

function showAnalysisAnswer(record, question) {
  if (record.finalSummary && (!question || question === record.analysisQuestion) && !record.followup?.next) {
    languageResult = { recordId: record.id, question: question || record.analysisQuestion || "", finalSummary: record.finalSummary, retry: true };
    $("language-result").hidden = false;
    $("submitted-question").textContent = question ? "질문 : " + question : "";
    message("language-answer", record.finalSummary);
    showLanguageStatus(record);
    return;
  }
  if (!question) {
    if (record.followup && record.finalSummary) {
      $("language-result").hidden = false;
      message("language-answer", record.finalSummary);
    }
    return;
  }

  languageResult = { recordId: record.id, question, finalSummary: record.followup ? record.finalSummary : undefined };
  $("submitted-question").textContent = "질문 : " + question;
  $("language-result").hidden = false;
  if (record.saved === false || record.followup?.next) {
    message("language-message", "추가 질문을 마치면 답변을 표시합니다.");
  } else {
    void requestLanguageAnswer();
  }
}

function showLanguageStatus(result) {
  const fallback = result.languageModel === "template";
  message("language-message", result.languageStatus?.message || (fallback ? "LLM 답변을 적용하지 못해 기본 설명을 표시했습니다. 다시 시도할 수 있습니다." : ""));
  $("retry-language").hidden = !fallback || result.languageStatus?.retryable === false;
}

async function requestLanguageAnswer() {
  if (!profile || !languageResult || languageRequest) return;
  const { recordId, question, finalSummary } = languageResult;
  const request = new AbortController();
  const expectedProfile = profile;
  languageRequest = request;
  $("retry-language").hidden = true;
  message("language-message", "답변을 작성하고 있습니다…");
  try {
    const result = await api("records/" + encodeURIComponent(recordId) + "/answer", { question, retry: languageResult.retry === true }, request.signal);
    if (languageRequest !== request || profile !== expectedProfile) return;
    message("language-answer", result.answer);
    languageResult.finalSummary = result.answer;
    languageResult.retry = result.languageModel === "template";
    showLanguageStatus(result);
  } catch (error) {
    if (languageRequest !== request || profile !== expectedProfile) return;
    reportError(error, "language-message", expectedProfile);
    if (error.status !== 401) {
      message("language-answer", finalSummary);
      $("retry-language").hidden = false;
    }
  } finally {
    if (languageRequest === request) languageRequest = undefined;
  }
}

$("retry-language").addEventListener("click", () => { void requestLanguageAnswer(); });

function clearAnalysisResult() {
  displayedRecordId = undefined;
  $("analysis-result").hidden = true;
  $("analysis-record").replaceChildren();
  $("analysis-followup").replaceChildren();
  resetLanguageResult();
  message("analysis-message");
}

function setAnalysisBusy(busy) {
  $("analysis-fields").disabled = busy;
  $("run-analysis").disabled = busy;
}

function discardDisplayedDraft() {
  const draftId = displayedDraftId;
  displayedDraftId = undefined;
  if (profile && draftId) void api("records/" + encodeURIComponent(draftId) + "/draft", undefined, undefined, "DELETE").catch(() => {});
}

function recordInputChanged(event) {
  if (event.target === $("analysis-question")) return;
  discardDisplayedDraft();
  pendingRecordId = undefined;
  clearAnalysisResult();
}

imageInput.addEventListener("change", () => { void showImagePreview(); });
analysisForm.addEventListener("input", recordInputChanged);
analysisForm.addEventListener("change", recordInputChanged);
analysisForm.addEventListener("reset", (event) => {
  if (followupRequest && profile) {
    event.preventDefault();
    return;
  }
  followupRequest?.abort();
  followupRequest = undefined;
  analysisForm.querySelector('button[type="reset"]').disabled = false;
  const request = analysisRequest;
  analysisRequest = undefined;
  request?.abort();
  discardDisplayedDraft();
  pendingRecordId = undefined;
  setAnalysisBusy(false);
  imageInput.value = "";
  clearImagePreview();
  clearAnalysisResult();
});
analysisForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!profile || analysisRequest || followupRequest) return;
  const expectedProfile = profile;
  const question = $("analysis-question").value.trim();
  const body = new FormData(analysisForm);
  const image = body.get("image");
  if (!image?.size || image.size > maxImageBytes) return message("analysis-message", imageFileMessage);
  if (question.length > 1000) return message("analysis-message", "질문은 1000자 이내로 입력해 주세요.");
  pendingRecordId ??= crypto.randomUUID();
  body.append("requestId", pendingRecordId);
  if (question) body.append("question", question);

  const request = new AbortController();
  analysisRequest = request;
  setAnalysisBusy(true);
  clearAnalysisResult();
  message("analysis-message", "이미지 분석 중입니다…");
  try {
    const { record } = await api("records/analyze", body, request.signal);
    if (analysisRequest !== request || profile !== expectedProfile) return;
    displayedRecordId = record.id;
    displayedDraftId = record.saved === false ? record.id : undefined;
    $("analysis-record").replaceChildren(recordWithGradcam(record));
    $("analysis-result").hidden = false;
    if (record.followup) {
      $("analysis-followup").append(followupPanel(record, () => {
        displayedDraftId = undefined;
        message("analysis-message", "최종 분석 결과가 저장되었습니다.");
        showAnalysisAnswer(record, question);
        refreshRecordViews();
      }));
    }
    showAnalysisAnswer(record, question);
    message("analysis-message", record.saved === false ? "추가 질문을 마치면 최종 결과가 저장됩니다." : "분석 결과가 저장되었습니다.");
    if (activePage === "analysis") $("analysis-result-title").focus();
    if (record.saved !== false) refreshRecordViews();
  } catch (error) {
    if (analysisRequest === request) reportError(error, "analysis-message", expectedProfile);
  } finally {
    if (analysisRequest === request) {
      analysisRequest = undefined;
      setAnalysisBusy(false);
    }
  }
});

function refreshRecordViews() {
  if (activePage === "home") void loadRecent();
  if (activePage === "stats") void loadStats();
  if (activePage === "search") {
    if (searchPending) searchRefreshPending = true;
    else void search();
  }
}

async function search(more = false) {
  if (!profile || searchPending) return;
  const expectedProfile = profile;
  const filter = more ? searchFilter : { field: $("search-field").value, query: $("search-query").value, cursor: null };
  if (!filter) return;
  searchPending = true;
  $("search-more").hidden = true;
  if (!more) $("search-results").replaceChildren();
  message("search-message", "기록을 불러오는 중입니다…");
  try {
    const { records, nextCursor } = await api("records/search", filter);
    if (profile !== expectedProfile) return;
    searchFilter = { ...filter, cursor: nextCursor };
    for (const record of records) {
      const details = element("details");
      details.append(element("summary", recordDescription(record)));
      details.append(recordWithGradcam(record, details));
      if (record.followup) details.append(followupPanel(record));
      else if (record.finalSummary) details.append(element("p", record.finalSummary, "language-answer"));
      const actions = element("div", undefined, "form-actions");
      const remove = element("button", "기록 삭제", "button danger-outline");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!window.confirm("이 분석 기록과 저장된 Grad-CAM을 삭제할까요?")) return;
        remove.disabled = true;
        try {
          await api("records/" + encodeURIComponent(record.id), undefined, undefined, "DELETE");
          if (profile !== expectedProfile) return;
          details.remove();
          if (displayedRecordId === record.id) recordInputChanged({});
          const remaining = $("search-results").childElementCount;
          message("search-message", remaining ? "선택한 기록을 삭제했습니다." : "기록을 삭제했습니다. 현재 표시할 기록이 없습니다.");
        } catch (error) {
          reportError(error, "search-message", expectedProfile);
        } finally {
          remove.disabled = false;
        }
      });
      actions.append(remove);
      details.append(actions);
      $("search-results").append(details);
    }
    $("search-more").hidden = !nextCursor;
    message("search-message", $("search-results").childElementCount ? "" : "표시할 분석 기록이 없습니다.");
  } catch (error) {
    reportError(error, "search-message", expectedProfile);
    if (more && profile === expectedProfile) $("search-more").hidden = false;
  } finally {
    searchPending = false;
    const refresh = searchRefreshPending || profile !== expectedProfile;
    searchRefreshPending = false;
    if (refresh && profile && activePage === "search") void search();
  }
}

searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void search();
});
$("search-more").addEventListener("click", () => { void search(true); });

async function loadRecent() {
  const expectedProfile = profile;
  try {
    const { records } = await api("records/search", {});
    if (profile !== expectedProfile) return;
    $("recent-list").replaceChildren(...records.slice(0, 3).map((record) =>
      element("li", record.patientName + " / " + record.patientNumber + " / " + displayDate(record.analyzedAt)),
    ));
    $("recent-list").hidden = !records.length;
    $("recent-empty").hidden = Boolean(records.length);
  } catch (error) {
    reportError(error, "workspace-message", expectedProfile);
  }
}

async function loadStats() {
  const expectedProfile = profile;
  $("stats-table").hidden = true;
  message("stats-message", "통계를 불러오는 중입니다…");
  try {
    const { groups } = await api("records/stats");
    if (profile !== expectedProfile) return;
    const headers = ["연령대", "분석 환자", "가장 많이 추정된 질병", ...groups[0].findings.map(({ korean }) => korean)];
    const rows = groups.map(({ ageBand, patients, findings }) => {
      const most = Math.max(...findings.map(({ count }) => count));
      const top = most ? findings.filter(({ count }) => count === most).map(({ korean }) => korean).join(", ") : "—";
      return [ageLabels[ageBand], patients + "명", most ? top + " (" + most + "명)" : top, ...findings.map(({ count }) => count + "명")];
    });
    const result = table(headers, rows);
    result.classList.add("stats-grid");
    $("stats-table").replaceChildren(result);
    $("stats-table").hidden = false;
    message("stats-message", groups.some(({ patients }) => patients) ? "" : "저장된 분석 기록이 없습니다.");
  } catch (error) {
    reportError(error, "stats-message", expectedProfile);
  }
}

document.querySelector(".skip").addEventListener("click", (event) => {
  event.preventDefault();
  $("main-content").focus();
});
window.addEventListener("hashchange", render);
window.addEventListener("pagehide", () => {
  $("workspace").hidden = true;
  clearImagePreview();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void restoreSession().then(() => { if (profile) void showImagePreview(); });
});
void restoreSession();
