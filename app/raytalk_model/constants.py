from pathlib import Path
import os
ROOT = Path(__file__).resolve().parents[1]
MODEL_ROOT = ROOT / "model"
CX_CKPT = MODEL_ROOT / "best.pt"
DENSENET_CKPT = MODEL_ROOT / "best_baseline.pth"
CAL_JSON = MODEL_ROOT / "calibration_thresholds_full4_70_30.json"
MODEL_ID = "m42-health/CXformer-small"
MODEL_REVISION = "e7d8d6bb7ee9dd93aa92361b958ab51a605a376d"
MODEL_MODE = "ensemble"
CX_SIZE = 518
ENSEMBLE_CX_WEIGHT = .70
DENSENET_WEIGHT = .30
DENSENET_PREPROCESS_NAME = "fit256_bicubic_imagenet"
LABELS = ["Atelectasis", "Cardiomegaly", "Consolidation", "Edema", "Pleural Effusion", "Pneumothorax"]
KO = dict(zip(LABELS, ["무기폐", "심비대", "폐경화", "폐부종", "흉수", "기흉"]))
MAX_QUESTIONS = 3
ASSUMED_EIG_PRIOR = .30
FOLLOWUP_MARGIN_RATIO = .20
FOLLOWUP_MIN_MARGIN = .008
CAM_SIGMA = 24.
CAM_ALPHA = .45
SHOW_CAM = True
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
