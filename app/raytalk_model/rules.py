"""Question, calibration, CAM audit and answer policies ported from CheXpert_1125.ipynb.
No legacy RayTalk/CXR website code is included.
"""
import json, re, hashlib
from pathlib import Path
import numpy as np
from .constants import *
_CONFIG = None
_sha_cache = {}
ALIASES = {'Atelectasis': ['무기폐', 'atelectasis'], 'Cardiomegaly': ['심비대', '심장비대', 'cardiomegaly'], 'Consolidation': ['폐경화', '폐 실질 경화', 'consolidation', '폐렴'], 'Edema': ['폐부종', 'pulmonary edema'], 'Pleural Effusion': ['흉수', '흉막삼출', '흉막 삼출', 'pleural effusion'], 'Pneumothorax': ['기흉', 'pneumothorax']}

def interpret_query(query):
    q = str(query).strip()
    if not q:
        raise ValueError('질문을 입력하세요.')
    lower = q.lower()
    mentioned = [d for d in LABELS if any((alias.lower() in lower for alias in ALIASES[d]))]
    if any((w in lower for w in ['전후', '이전 영상', '호전', '악화', '변화', '비교'])):
        kind = 'change'
    elif any((w in lower for w in ['어디', '어느 쪽', '위치', '부위'])):
        kind = 'location'
    elif any((w in lower for w in ['심해', '심각', '중증', '위험한', 'severity'])):
        kind = 'severity'
    elif len(mentioned) > 1:
        kind = 'multiple'
    elif mentioned:
        kind = 'specific'
    elif any((w in lower for w in ['정상', '이상 없', '문제 없'])):
        kind = 'normal'
    else:
        kind = 'overview'
    return {'type': kind, 'mentioned': mentioned, 'query': q}

def load_calibration():
    global _CONFIG
    if _CONFIG is not None:
        return _CONFIG
    if MODEL_MODE == 'cxformer':
        _CONFIG = {'thresholds': {d: 0.5 for d in LABELS}, 'calibrators': None, 'mode': 'cxformer_test'}
        return _CONFIG
    if not CAL_JSON.is_file():
        raise FileNotFoundError(f'7:3 앙상블 보정 파일 없음: {CAL_JSON}')
    data = json.loads(CAL_JSON.read_text(encoding='utf-8'))
    if data.get('labels') != LABELS:
        raise ValueError('보정 파일의 질환 순서가 다릅니다.')
    if data.get('weights') != {'CXformer': 0.7, 'DenseNet': 0.3}:
        raise ValueError('앙상블 비율이 다릅니다.')
    if data.get('cxformer_sha256') != sha256_file(CX_CKPT) or data.get('dense_sha256') != sha256_file(DENSENET_CKPT):
        raise ValueError('보정 파일과 체크포인트가 일치하지 않습니다.')
    if data.get('dense_preprocess') != DENSENET_PREPROCESS_NAME:
        raise ValueError('DenseNet 전처리 설정이 다릅니다.')
    if not data.get('dense_preprocess_verified'):
        raise ValueError('전처리 검증 정보가 없습니다.')
    _CONFIG = {'thresholds': {d: float(data['per_disease'][d]['threshold']) for d in LABELS}, 'calibrators': data['per_disease'], 'raw': data}
    return _CONFIG

def sigmoid_np(logit):
    x = np.asarray(logit, dtype=np.float64)
    return 1 / (1 + np.exp(-np.clip(x, -50, 50)))

def logit_np(prob):
    p = np.clip(np.asarray(prob, dtype=np.float64), 1e-07, 1 - 1e-07)
    return np.log(p / (1 - p))

def calibrate_ensemble(probs):
    cfg = load_calibration()
    arr = np.asarray(probs, dtype=np.float64)
    if arr.shape != (len(LABELS),):
        raise ValueError('앙상블 입력 확률은 여섯 개여야 합니다.')
    out = np.empty_like(arr)
    for i, d in enumerate(LABELS):
        cal = cfg['calibrators'][d]['calibrator']
        if cal.get('method') != 'platt_logit':
            raise ValueError('지원하지 않는 새 모델 보정 방식')
        out[i] = sigmoid_np(float(cal['slope']) * logit_np(arr[i]) + float(cal['intercept']))
    if not np.isfinite(out).all():
        raise ValueError('확률 보정에서 유효하지 않은 값 발생')
    return out

def check_runtime_config():
    if MODEL_MODE != 'ensemble':
        raise ValueError('최종 프로젝트는 MODEL_MODE="ensemble"을 사용합니다.')
    if not np.isclose(ENSEMBLE_CX_WEIGHT, 0.7) or not np.isclose(DENSENET_WEIGHT, 0.3):
        raise ValueError('7:3 앙상블 비율이 변경됐습니다.')
    for name, p in [('CXformer', CX_CKPT), ('DenseNet', DENSENET_CKPT)]:
        if not Path(p).is_file():
            raise FileNotFoundError(f'{name} 체크포인트 파일 없음: {p}')
    _ = load_calibration()
    return {'mode': MODEL_MODE, 'weights': (ENSEMBLE_CX_WEIGHT, DENSENET_WEIGHT), 'cxformer': str(CX_CKPT), 'dense': str(DENSENET_CKPT), 'calibration': str(CAL_JSON)}

def resolve_cx_weight():
    return float(ENSEMBLE_CX_WEIGHT)

def get_model_scores(cx_logits, dense_logits=None):
    cx_probs = sigmoid_np(cx_logits)
    if MODEL_MODE == 'cxformer':
        return cx_probs
    if MODEL_MODE != 'ensemble':
        raise ValueError('MODEL_MODE는 ensemble 또는 cxformer입니다.')
    if dense_logits is None:
        raise ValueError('앙상블에서는 DenseNet 점수가 필요합니다.')
    weight = resolve_cx_weight()
    if not 0 <= weight <= 1:
        raise ValueError('ENSEMBLE_CX_WEIGHT는 0~1이어야 합니다.')
    combined = weight * cx_probs + (1 - weight) * sigmoid_np(dense_logits)
    return calibrate_ensemble(combined)

def choose_cam_target(info, scores, thresholds):
    positives = [d for i, d in enumerate(LABELS) if scores[i] >= thresholds[d]]
    if not positives:
        return None
    if info['mentioned']:
        targets = [d for d in info['mentioned'] if d in positives]
        if not targets:
            return None
    else:
        targets = positives
    return max(targets, key=lambda d: float(scores[LABELS.index(d)]))

def choose_followup_target(info, scores, thresholds):
    candidates = info['mentioned'] if info['mentioned'] else LABELS

    def is_uncertain(d):
        threshold = float(thresholds[d])
        margin = max(FOLLOWUP_MIN_MARGIN, FOLLOWUP_MARGIN_RATIO * min(threshold, 1 - threshold))
        return abs(float(scores[LABELS.index(d)]) - threshold) <= margin
    uncertain = [d for d in candidates if is_uncertain(d)]
    if not uncertain:
        return None
    return min(uncertain, key=lambda d: abs(float(scores[LABELS.index(d)]) - thresholds[d]))

def sha256_file(path):
    path = Path(path)
    key = (str(path), path.stat().st_size, path.stat().st_mtime_ns)
    if key not in _sha_cache:
        h = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b''):
                h.update(chunk)
        _sha_cache[key] = h.hexdigest()
    return _sha_cache[key]

def _off_target_mask(shape):
    H, W = shape
    yy, xx = np.mgrid[0:H, 0:W]
    x = (xx + 0.5) / W
    y = (yy + 0.5) / H
    return (y < 0.23) & ((x < 0.33) | (x > 0.67)) | (y < 0.12) & (0.33 <= x) & (x <= 0.67) | (y < 0.04) | (x < 0.025) | (x > 0.975)

def audit_gradcam(heat):
    h = np.asarray(heat, dtype=np.float32)
    if h.ndim != 2 or not np.isfinite(h).all():
        return {'status': 'HIDE', 'reason': 'CAM_INVALID'}
    if float(h.max()) <= 1e-10:
        return {'status': 'HIDE', 'reason': 'CAM_ZERO'}
    if float(h.std()) / max(float(h.max()), 1e-12) < 0.01:
        return {'status': 'HIDE', 'reason': 'CAM_FLAT'}
    mask = _off_target_mask(h.shape)
    mass = float(h[mask].sum() / max(float(h.sum()), 1e-12))
    hot = h >= np.quantile(h, 0.95)
    hotspot = float((hot & mask).sum() / max(int(hot.sum()), 1))
    reason = 'CAM_PASSED_HEURISTIC'
    status = 'SHOW'
    if mass >= 0.45 and hotspot >= 0.55:
        status, reason = ('REVIEW', 'STRONG_TOP_NECK_SHOULDER_SUSPECT')
    elif mass >= 0.25 or hotspot >= 0.4:
        status, reason = ('REVIEW', 'TOP_NECK_SHOULDER_SUSPECT')
    return {'status': status, 'reason': reason, 'offtarget_mass': mass, 'offtarget_hotspot': hotspot}

def entropy(p):
    p = float(np.clip(p, 1e-10, 1 - 1e-10))
    return -p * np.log2(p) - (1 - p) * np.log2(1 - p)

def eig(prior, se, sp):
    py = prior * se + (1 - prior) * (1 - sp)
    pn = 1 - py
    post_y = prior * se / max(py, 1e-12)
    post_n = prior * (1 - se) / max(pn, 1e-12)
    return float(max(0.0, entropy(prior) - py * entropy(post_y) - pn * entropy(post_n)))

def normalize_answer(x):
    val = str(x).strip().lower()
    for name, opts in {'yes': ['1', '예', '네', 'yes', 'y'], 'no': ['2', '아니요', '아니오', 'no', 'n'], 'unknown': ['3', '모름', '모르겠음', 'unknown', 'u', '']}.items():
        if val in opts:
            return name
    raise ValueError('1=예, 2=아니요, 3=모름 중 하나로 입력')

def next_question(target, records, prior=None):
    quant_pool = QUANT_POOLS.get(target, [])
    qual_pool = QUAL_POOLS.get(target, [])
    quant_budget = min(MAX_QUESTIONS, 2 if qual_pool else MAX_QUESTIONS, len(quant_pool))
    qual_budget = min(MAX_QUESTIONS - quant_budget, len(qual_pool))
    if len(records) >= quant_budget + qual_budget:
        return None
    used = {r['qid'] for r in records}
    remain_quant = [q for q in quant_pool if q not in used]
    if len([r for r in records if r['qid'] in quant_pool]) < quant_budget and remain_quant:
        qid = max(remain_quant, key=lambda k: (eig(ASSUMED_EIG_PRIOR, float(QDB[k]['se']), float(QDB[k]['sp'])), -int(k[1:])))
    else:
        remain_qual = [q for q in qual_pool if q not in used]
        if not remain_qual:
            return None
        qid = remain_qual[0]
    return QDB[qid]

def add_followup_record(target, records, prior, q, answer):
    answer = normalize_answer(answer)
    r = {'qid': q['qid'], 'question': q['text'], 'short_question': EVIDENCE_Q_SHORT[q['qid']], 'answer': answer, 'answer_ko': ANS_KO[answer], 'clinical_target': q.get('clinical_target'), 'source': q.get('source'), 'caveat': q.get('caveat')}
    return (records + [r], prior)

QUESTIONS = [{'qid': 'Q01', 'text': '최근 전신마취를 동반한 수술을 받았나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK545316/', 'evidence': '정성', 'caveat': '수술 직후 집단의 위험인자, 전체 X-ray 유효 LR 미확보'}, {'qid': 'Q02', 'text': '최근 장기간 누워 있거나 움직임이 제한됐나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK545316/', 'evidence': '정성', 'caveat': '침상안정과 무기폐 연관, 2×2 진단표 미확보'}, {'qid': 'Q03', 'text': '만성 기관지염 등 호흡기질환을 진단받았나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK545316/', 'evidence': '정성·재검토', 'caveat': '광범위한 호흡기질환 과거력이 무기폐를 구별한다는 근거 약함; 질문 수정 권장'}, {'qid': 'Q04', 'text': '고혈압을 진단받은 적이 있나요?', 'clinical_target': 'hf', 'se': 0.669, 'sp': 0.507, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': 'EIG는 심비대가 아닌 급성 심부전 진단에 대한 값'}, {'qid': 'Q05', 'text': '심근병증이나 심장판막 질환을 진단받았나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK542296/', 'evidence': '정성', 'caveat': '심비대 원인 연관성만; 직접 LR 미확보'}, {'qid': 'Q06', 'text': '과거 심근경색을 진단받은 적이 있나요?', 'clinical_target': 'hf', 'se': 0.318, 'sp': 0.871, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': '심부전 진단 LR이므로 심비대 자체에 직접 사용 금지'}, {'qid': 'Q07', 'text': '측정한 체온이 최근 38°C 이상이었나요?', 'clinical_target': 'pneumonia', 'se': 0.4, 'sp': 0.88, 'source': 'https://www.nature.com/articles/s41598-019-44145-y', 'evidence': '간접정량', 'caveat': '온도 ≥38°C로 정리했지만 메타분석 일부 연구 ≥37.8°C 포함'}, {'qid': 'Q08', 'text': '최근 기침이 있나요?', 'clinical_target': 'pneumonia', 'se': 0.91, 'sp': 0.28, 'source': 'https://www.nature.com/articles/s41598-019-44145-y', 'evidence': '간접정량', 'caveat': '일부 원 연구가 기침 환자로 모집되어 선택 편향 가능'}, {'qid': 'Q09', 'text': '측정한 호흡수가 분당 20회 이상인가요?', 'clinical_target': 'pneumonia', 'se': 0.29, 'sp': 0.91, 'source': 'https://www.nature.com/articles/s41598-019-44145-y', 'evidence': '간접정량', 'caveat': '원 연구별 20/22/24회 기준이 혼합; 심부전용 LR 아님'}, {'qid': 'Q10', 'text': '측정한 맥박수가 분당 100회를 넘나요?', 'clinical_target': 'pneumonia', 'se': 0.33, 'sp': 0.88, 'source': 'https://www.nature.com/articles/s41598-019-44145-y', 'evidence': '간접정량', 'caveat': '원 연구 일부 ≥100과 >100 혼합'}, {'qid': 'Q11', 'text': '기존에 심부전을 진단받은 적이 있나요?', 'clinical_target': 'hf', 'se': 0.555, 'sp': 0.802, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': '이미지 Edema/흉수/심비대 각각에 대한 LR로 쓰면 안 됨'}, {'qid': 'Q12', 'text': '누우면 숨이 차고 앉으면 편해지나요?', 'clinical_target': 'hf', 'se': 0.521, 'sp': 0.705, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': '기좌호흡과 야간 호흡곤란은 상관성이 높음'}, {'qid': 'Q13', 'text': '밤에 갑자기 숨이 차서 깬 적이 있나요?', 'clinical_target': 'hf', 'se': 0.462, 'sp': 0.739, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': 'PND; 다른 심부전 증상과 의존성 있음'}, {'qid': 'Q14', 'text': '최근 다리나 발이 부었나요?', 'clinical_target': 'hf', 'se': 0.519, 'sp': 0.752, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6860389/', 'evidence': '간접정량', 'caveat': '다리 부종과 기좌호흡은 독립 아님'}, {'qid': 'Q15', 'text': '간경변 등 만성 간질환이 있나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC5849448/', 'evidence': '정성', 'caveat': '흉수의 원인 설명; 존재 여부에 대한 진단 LR 미확보'}, {'qid': 'Q16', 'text': '암을 진단받거나 치료받은 적이 있나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC5849448/', 'evidence': '정성', 'caveat': '악성흉수 관련 병력이나 비암성 흉수도 흔함; 직접 LR 미확보'}, {'qid': 'Q17', 'text': '신부전이나 신증후군을 진단받았나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.aafp.org/afp/2023/1100/pleural-effusion', 'evidence': '정성', 'caveat': '체액저류 관련 병력; 직접 LR 미확보'}, {'qid': 'Q18', 'text': '갑자기 한쪽 가슴에 날카로운 통증이 생겼나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK538316/', 'evidence': '정성', 'caveat': '기흉 징후이나 무증상 가능; 양성 진단을 확정하지 못함'}, {'qid': 'Q19', 'text': '갑자기 숨이 차기 시작했나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://www.ncbi.nlm.nih.gov/books/NBK538316/', 'evidence': '정성', 'caveat': '숨참은 비특이적; 폐렴 일반 dyspnea LR과 구별'}, {'qid': 'Q20', 'text': '과거 기흉을 진단받은 적이 있나요?', 'clinical_target': None, 'se': None, 'sp': None, 'source': 'https://thorax.bmj.com/content/78/Suppl_3/s1.long', 'evidence': '정성', 'caveat': '재발 위험과 현재 영상상 기흉 존재 LR은 다름'}]

QUANT_POOLS = {'Cardiomegaly': ['Q04', 'Q06', 'Q11', 'Q12', 'Q13', 'Q14'], 'Edema': ['Q04', 'Q06', 'Q11', 'Q12', 'Q13', 'Q14'], 'Pleural Effusion': ['Q04', 'Q06', 'Q11', 'Q12', 'Q13', 'Q14'], 'Consolidation': ['Q07', 'Q08', 'Q09', 'Q10']}

QUAL_POOLS = {'Atelectasis': ['Q01', 'Q02', 'Q03'], 'Cardiomegaly': ['Q05'], 'Pleural Effusion': ['Q15', 'Q16', 'Q17'], 'Pneumothorax': ['Q18', 'Q19', 'Q20']}

TARGET_CLINICAL = {'Cardiomegaly': 'hf', 'Edema': 'hf', 'Pleural Effusion': 'hf', 'Consolidation': 'pneumonia'}

QDB = {q['qid']: q for q in QUESTIONS}

ANS_KO = {'yes': '예', 'no': '아니요', 'unknown': '모름'}

EVIDENCE_Q_SHORT = {'Q01': '전신마취 수술', 'Q02': '장기간 움직임 제한', 'Q03': '만성 호흡기질환 병력', 'Q04': '고혈압 병력', 'Q05': '심근병증·판막질환', 'Q06': '과거 심근경색', 'Q07': '38°C 이상 발열', 'Q08': '최근 기침', 'Q09': '빠른 호흡', 'Q10': '빠른 맥박', 'Q11': '심부전 병력', 'Q12': '기좌호흡', 'Q13': '야간 호흡곤란', 'Q14': '다리·발 부종', 'Q15': '만성 간질환', 'Q16': '암 병력', 'Q17': '신장질환', 'Q18': '갑작스러운 한쪽 흉통', 'Q19': '갑작스러운 숨참', 'Q20': '기흉 병력'}

FOLLOWUP_MEANING = {'Q01': ('최근 수술과 전신마취는 폐가 충분히 펴지지 않는 무기폐가 발생하기 쉬운 상황과 관련됩니다.', '최근 수술이나 전신마취 병력은 보고되지 않았습니다. 그렇더라도 무기폐가 배제되지는 않습니다.'), 'Q02': ('오랫동안 누워 있거나 움직이지 못하면 폐 일부의 환기가 줄어 무기폐 위험이 높아질 수 있습니다.', '장기간 움직임이 제한된 병력은 보고되지 않았습니다.'), 'Q03': ('기존 호흡기질환 병력은 호흡 상태를 이해하는 참고 정보이지만, 무기폐의 존재를 직접 확인해 주지는 않습니다.', '관련 만성 호흡기질환 병력은 보고되지 않았습니다.'), 'Q04': ('고혈압은 심장에 장기적으로 부담을 줄 수 있는 병력으로, 심장 관련 질환을 평가할 때 참고합니다.', '고혈압 병력은 보고되지 않았습니다. 이 사실만으로 심부전을 배제할 수는 없습니다.'), 'Q05': ('심근병증이나 심장판막 질환은 심장 크기와 기능의 변화에 관련될 수 있는 병력입니다.', '심근병증 또는 판막 질환 병력은 보고되지 않았습니다.'), 'Q06': ('과거 심근경색은 심장 기능 저하 및 심부전의 위험과 관련된 병력입니다.', '과거 심근경색 병력은 보고되지 않았습니다.'), 'Q07': ('높은 발열은 폐렴 같은 감염성 질환에서 나타날 수 있는 증상이지만, 발열만으로 폐렴을 확진할 수는 없습니다.', '높은 발열은 보고되지 않았습니다. 그러나 열이 없다고 폐렴이 배제되지는 않습니다.'), 'Q08': ('기침은 폐렴에서 흔히 나타날 수 있지만 여러 호흡기질환에서도 나타나는 비특이적 증상입니다.', '기침은 없다고 답했습니다. 기침이 없더라도 폐렴을 완전히 배제할 수는 없습니다.'), 'Q09': ('호흡수가 빨라지는 것은 폐렴 등 호흡기 문제에서 관찰될 수 있는 징후입니다.', '빠른 호흡은 보고되지 않았습니다. 그렇더라도 폐렴을 배제할 수는 없습니다.'), 'Q10': ('맥박이 빨라지는 것은 감염이나 호흡곤란 등 여러 상황에서 나타날 수 있는 비특이적 징후입니다.', '맥박이 빠르다고 보고되지는 않았습니다.'), 'Q11': ('과거 심부전 진단은 현재의 호흡기 증상과 체액 저류를 해석할 때 중요한 병력입니다.', '이전에 심부전 진단을 받은 적은 없다고 답했습니다. 처음 발생한 심부전 가능성까지 배제하는 것은 아닙니다.'), 'Q12': ('누우면 숨이 차고 앉으면 나아지는 기좌호흡은 심부전에서 나타날 수 있는 대표적인 증상 중 하나입니다.', '기좌호흡은 없다고 답했지만, 이것만으로 심부전을 배제할 수는 없습니다.'), 'Q13': ('잠을 자다가 숨이 차서 깨는 야간 호흡곤란은 심부전과 관련해 확인하는 증상입니다.', '밤에 숨이 차서 깨는 증상은 없다고 답했습니다. 이것만으로 심부전을 배제할 수는 없습니다.'), 'Q14': ('다리와 발의 부종은 체액 저류를 시사할 수 있고 심부전에서도 나타나지만, 다른 원인도 가능합니다.', '다리나 발의 부종은 없다고 답했습니다. 부종이 없다고 심부전이 배제되지는 않습니다.'), 'Q15': ('만성 간질환은 체액 저류 및 흉수의 원인 평가에서 고려할 수 있는 병력입니다.', '만성 간질환 병력은 보고되지 않았습니다.'), 'Q16': ('암 병력은 흉수가 생긴 원인을 평가할 때 확인하는 정보 중 하나입니다. 암 병력만으로 원인을 확정할 수는 없습니다.', '암 병력은 보고되지 않았습니다. 악성 흉수 여부를 이 답변만으로 판단할 수는 없습니다.'), 'Q17': ('일부 신장질환은 체액 저류와 관련되어 흉수의 원인을 살펴볼 때 참고합니다.', '관련 신장질환 병력은 보고되지 않았습니다.'), 'Q18': ('갑자기 발생한 한쪽의 날카로운 흉통은 기흉에서 나타날 수 있는 특징적인 증상 중 하나입니다. 다른 원인도 가능합니다.', '갑작스러운 한쪽 흉통은 없다고 답했습니다. 그러나 기흉을 완전히 배제할 수는 없습니다.'), 'Q19': ('갑자기 숨이 차는 증상은 기흉에서 나타날 수 있지만 다른 호흡기질환에서도 발생합니다.', '갑작스러운 호흡곤란은 없다고 답했습니다. 호흡곤란이 뚜렷하지 않은 기흉도 있을 수 있습니다.'), 'Q20': ('과거 기흉 병력은 재발 가능성을 검토할 때 참고하는 정보입니다.', '기흉을 진단받은 병력은 없다고 답했습니다. 첫 기흉의 가능성을 배제하는 정보는 아닙니다.')}

RADIOLOGY_BACKGROUND = {'Atelectasis': '무기폐는 폐 일부의 환기가 줄고 부피가 감소해 음영이 증가하거나 주변 구조가 당겨져 보이는 소견과 연관됩니다.', 'Cardiomegaly': '심비대는 심장의 윤곽이 상대적으로 크게 보이는 소견으로, 촬영 자세와 방식에 따라 크기 평가가 달라질 수 있습니다.', 'Consolidation': '폐경화는 공기가 있어야 할 폐 조직이 비교적 희게 나타나는 음영 변화로, 폐렴 이외의 원인으로도 발생할 수 있습니다.', 'Edema': '폐부종은 폐 안의 체액 증가와 관련되며 폐야에 양측성 또는 퍼지는 음영 변화가 동반될 수 있습니다.', 'Pleural Effusion': '흉수는 폐 주변 흉막 공간에 액체가 모이는 상태로, 아래쪽 폐 경계가 흐려지거나 흉곽 하부에 음영이 생길 수 있습니다.', 'Pneumothorax': '기흉은 폐 바깥의 흉막 공간에 공기가 차는 상태로, 폐의 경계선과 주변 폐혈관 음영 감소 등이 대표적인 영상 단서입니다.'}

def followup_summary(target, records):
    if not records:
        return ''
    yes = [r for r in records if r['answer'] == 'yes']
    no = [r for r in records if r['answer'] == 'no']
    unknown = [r for r in records if r['answer'] == 'unknown']
    parts = []
    if yes:
        parts.append('추가 질문에서 ' + ', '.join((r['short_question'] for r in yes)) + '이(가) 확인됐습니다.')
    if no:
        parts.append(', '.join((r['short_question'] for r in no)) + '은(는) 없다고 답했습니다.')
    if unknown:
        parts.append(', '.join((r['short_question'] for r in unknown)) + '은(는) 확인되지 않았습니다.')
    if unknown or len(yes) <= 1:
        parts.append('확인된 정보가 제한적이므로 영상에서 의심한 소견을 증상만으로 확정하거나 배제할 수 없습니다.')
    else:
        parts.append('해당 답변은 관련 질환을 검토할 때 참고할 수 있지만 영상 소견의 존재를 확정하지는 않습니다.')
    parts.append('X-ray 모델이 제시한 분류 결과는 후속 답변으로 변경하지 않았습니다.')
    return ' '.join(parts)

def build_answer(report, records=None, ask_followup=False):
    records = records or []
    info = report['query_info']
    scores = report['scores']
    thresholds = report['thresholds']
    positives = sorted([d for d in LABELS if scores[d] >= thresholds[d]], key=lambda d: -scores[d])
    mentioned = info['mentioned']
    kind = info['type']
    lines = ['[영상 분석 결과]']
    if records:
        target = report.get('followup_target')
        if target:
            status = '의심되는' if target in positives else '뚜렷하게 분류되지 않은'
            lines.append(f'X-ray에서는 {KO[target]} 소견이 {status} 상태로 평가됐습니다. 이 판정은 추가 응답으로 바뀌지 않았습니다.')
        else:
            lines.append('영상 분류 결과는 추가 응답과 독립적으로 유지됐습니다.')
        lines.append('\n[추가 질문 종합]')
        text = generate_followup_language(report, records)
        lines.append(text)
    elif mentioned:
        desc = []
        for d in mentioned:
            status = '판단 기준 이상입니다' if d in positives else '판단 기준 미만입니다'
            desc.append(f'{KO[d]} 모델 점수는 {scores[d] * 100:.1f}%로 {status}')
        lines.append('질문하신 항목을 분석한 결과, ' + ', '.join(desc) + '.')
        lines.append(' '.join((RADIOLOGY_BACKGROUND[d] for d in mentioned[:2])))
    elif positives:
        names = ', '.join((f'{KO[d]}({scores[d] * 100:.1f}%)' for d in positives[:3]))
        lines.append(f'영상에서 분류 기준을 넘은 소견: {names}' + (' 등.' if len(positives) > 3 else '.'))
        lines.append(' '.join((RADIOLOGY_BACKGROUND[d] for d in positives[:2])))
    else:
        lines.append('여섯 가지 대상 소견은 모두 모델 판정 기준 미만이었습니다. 이것만으로 정상 X-ray라고 단정할 수 없습니다.')
    if '폐렴' in info['query']:
        lines.append('폐경화는 영상 소견이며, 폐렴 진단은 증상과 검사를 함께 고려해야 합니다.')
    if kind == 'severity':
        lines.append('이 모델 점수는 질환의 심각도를 측정하는 수치가 아닙니다.')
    if kind == 'change':
        lines.append('이전 영상이 없으므로 시간에 따른 변화는 판단하지 않았습니다.')
    if kind == 'location' and report.get('cam_overlay') is None:
        lines.append('신뢰 가능한 위치 시각화가 확보되지 않아 구체적인 부위를 단정하지 않습니다.')
    if report.get('cam_overlay') is not None:
        d = report['cam_target']
        region = report.get('cam_region', '')
        lines.append('\n[시각적 분석 근거]')
        lines.append(f"CXformer Grad-CAM에서 {region or '일부 영상 영역'}이 강조됩니다. 이는 {KO[d]} 예측과 관련된 모델 활성화이며 실제 병변 위치의 확정 근거는 아닙니다.")
    elif report.get('cam_status') == 'REVIEW':
        lines.append('Grad-CAM이 목·어깨·영상 외곽으로 치우칠 가능성이 있어 시각화를 표시하지 않았습니다.')
    if not records and ask_followup and report.get('followup_target'):
        d = report['followup_target']
        lines.append(f'\n{KO[d]}의 모델 점수가 판단 경계에 가까워 병력과 증상을 추가로 확인합니다.')
    lines.append('\n※ 연구·교육용 분석입니다. 임상 진단을 대신하지 않으며 증상이 지속되거나 급격히 악화되면 진료가 필요합니다.')
    return '\n\n'.join(lines)

def generate_followup_language(report, records):
    return followup_summary(report.get("followup_target"), records)
