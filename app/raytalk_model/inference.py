"""Exact notebook inference, using the packaged config and full checkpoint offline."""
import io, json, math, re, hashlib, warnings, threading
from pathlib import Path
import numpy as np
from PIL import Image, ImageOps
from scipy.ndimage import gaussian_filter
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import torch
from torch import nn
import torch.nn.functional as F
from torchvision.models import densenet121
from transformers import AutoModel, AutoConfig
from .cx_processor import CustomBitImageProcessor
from .constants import *
from .rules import *
_DEVICE = torch.device(os.environ.get("RAYTALK_DEVICE", "cpu") if os.environ.get("RAYTALK_DEVICE", "cpu") != "auto" else ("cuda" if torch.cuda.is_available() else "cpu"))
_CX_RUNTIME = None
_DENSE_RUNTIME = None
class StandardizedHead(nn.Module):

    def __init__(self, state):
        super().__init__()
        self.register_buffer('mu', state['mu'].detach().float().clone())
        self.register_buffer('sd', state['sd'].detach().float().clone().clamp_min(0.001))
        self.fc = nn.Linear(int(state['mu'].numel()), len(LABELS))
        self.load_state_dict(state, strict=True)

    def forward(self, z):
        return self.fc((z.float() - self.mu) / self.sd)

class CXformerFinal(nn.Module):

    def __init__(self, head_state):
        super().__init__()
        self.backbone = AutoModel.from_config(AutoConfig.from_pretrained(str(MODEL_ROOT / "cxformer"), local_files_only=True))
        self.head = StandardizedHead(head_state)

    def forward(self, x):
        out = self.backbone(pixel_values=x, output_hidden_states=True, return_dict=True)
        hidden = out.hidden_states
        if hidden is None or len(hidden) < 5:
            raise RuntimeError('CXformer hidden_states 구성이 예상과 다릅니다.')
        last4 = [self.backbone.layernorm(z) if hasattr(self.backbone, 'layernorm') else z for z in hidden[-4:]]
        cls = torch.cat([z[:, 0, :] for z in last4], dim=-1)
        patch_size = int(getattr(self.backbone.config, 'patch_size', 14))
        patch_n = x.shape[-2] // patch_size * (x.shape[-1] // patch_size)
        special = last4[-1].shape[1] - patch_n
        if special != 5:
            raise ValueError(f'CXformer 특수 토큰 수 오류: {special}')
        patch_mean = last4[-1][:, special:, :].mean(dim=1)
        return self.head(torch.cat([cls, patch_mean], dim=-1))

def _read_checkpoint(path, name):
    path = Path(path).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f'{name} 파일을 찾을 수 없습니다. 설정 셀의 경로를 수정하세요: {path}')
    return torch.load(path, map_location='cpu', weights_only=True)

def _extract_state(checkpoint):
    if isinstance(checkpoint, dict):
        for key in ('model_state', 'model_state_dict', 'state_dict', 'model'):
            if key in checkpoint and isinstance(checkpoint[key], dict):
                return checkpoint[key]
        if checkpoint and all((torch.is_tensor(v) for v in checkpoint.values())):
            return checkpoint
    raise ValueError('체크포인트 모델 가중치 형식을 확인할 수 없습니다.')

def load_cxformer():
    global _CX_RUNTIME
    if _CX_RUNTIME is not None:
        return _CX_RUNTIME
    checkpoint = _read_checkpoint(CX_CKPT, 'CXformer')
    if checkpoint.get('labels', LABELS) != LABELS or checkpoint.get('condition', '518_crop') != '518_crop':
        raise ValueError('CXformer 라벨 순서 또는 518_crop 학습 조건이 불일치합니다.')
    state = dict(_extract_state(checkpoint))
    if 'head.feature_mean' in state:
        state['head.mu'] = state.pop('head.feature_mean')
        state['head.sd'] = state.pop('head.feature_std')
    keys = ['head.mu', 'head.sd', 'head.fc.weight', 'head.fc.bias']
    head_state = {k[5:]: state[k] for k in keys}
    model = CXformerFinal(head_state)
    model.load_state_dict(state, strict=True)
    model = model.to(_DEVICE).eval()
    processor = CustomBitImageProcessor.from_pretrained(str(MODEL_ROOT / 'cxformer'), local_files_only=True)
    patch = int(model.backbone.config.patch_size)
    grid = CX_SIZE // patch
    special = 1 + int(getattr(model.backbone.config, 'num_register_tokens', 4))
    if (grid, special) != (37, 5):
        raise ValueError(f'Grad-CAM 모델 토큰 설정이 변경됐습니다: {(grid, special)}')
    _CX_RUNTIME = {'model': model, 'processor': processor, 'layer': model.backbone.encoder.layer[-1].norm1, 'grid': grid, 'special': special}
    return _CX_RUNTIME

def load_densenet():
    global _DENSE_RUNTIME
    if _DENSE_RUNTIME is not None:
        return _DENSE_RUNTIME
    ckpt = _read_checkpoint(DENSENET_CKPT, 'DenseNet')
    if isinstance(ckpt, dict) and ckpt.get('labels', LABELS) != LABELS:
        raise ValueError('DenseNet 체크포인트의 라벨 순서가 다릅니다.')
    state = dict(_extract_state(ckpt))
    for prefix in ('module.', 'model.', 'net.', 'densenet.'):
        while state and all((k.startswith(prefix) for k in state)):
            state = {k[len(prefix):]: v for k, v in state.items()}
    if 'classifier.0.weight' in state and 'classifier.weight' not in state:
        state['classifier.weight'] = state.pop('classifier.0.weight')
        state['classifier.bias'] = state.pop('classifier.0.bias')
    if tuple(state['classifier.weight'].shape) != (len(LABELS), 1024):
        raise ValueError('DenseNet의 분류 헤드가 현재 여섯 질환과 일치하지 않습니다.')
    model = densenet121(weights=None)
    channels = int(state['features.conv0.weight'].shape[1])
    if channels not in (1, 3):
        raise ValueError('예상하지 못한 DenseNet 입력 채널 수')
    if channels == 1:
        model.features.conv0 = nn.Conv2d(1, 64, kernel_size=7, stride=2, padding=3, bias=False)
    model.classifier = nn.Linear(1024, len(LABELS))
    model.load_state_dict(state, strict=True)
    _DENSE_RUNTIME = {'model': model.to(_DEVICE).eval(), 'channels': channels, 'transform': None}
    return _DENSE_RUNTIME

def _clip_norm_cam(x):
    arr = np.asarray(x, dtype=np.float32)
    if not np.isfinite(arr).all():
        raise ValueError('Grad-CAM 배열이 유효하지 않습니다.')
    arr = np.maximum(arr, 0)
    return arr / max(float(arr.max()), 1e-08)

def cam_region(heat):
    if heat is None or np.max(heat) < 1e-06:
        return ''
    h, w = heat.shape
    power = np.maximum(heat, 0) ** 2
    choices = []
    for iy in range(3):
        for ix in range(3):
            y1, y2 = (round(h * iy / 3), round(h * (iy + 1) / 3))
            x1, x2 = (round(w * ix / 3), round(w * (ix + 1) / 3))
            choices.append((float(power[y1:y2, x1:x2].mean()), iy, ix))
    _, iy, ix = max(choices)
    return ['화면 왼쪽', '화면 중앙', '화면 오른쪽'][ix] + ' ' + ['위쪽', '가운데', '아래쪽'][iy]

def _cx_input(image, rt):
    img = ImageOps.fit(image.convert('RGB'), (CX_SIZE, CX_SIZE), method=Image.Resampling.BICUBIC)
    x = rt['processor'](images=img, do_resize=False, do_center_crop=False, return_tensors='pt')['pixel_values'].to(_DEVICE)
    return img, x

def _patches(t, rt):
    if t.ndim != 3 or t.shape[1] != rt['special'] + rt['grid'] ** 2:
        raise ValueError('Grad-CAM 토큰 크기 불일치')
    return t[:, rt['special']:, :].reshape(t.shape[0], rt['grid'], rt['grid'], t.shape[-1]).permute(0, 3, 1, 2).float()


def _audited_heat(a, gradient, rt):
    weights = _patches(gradient, rt).mean(dim=(2, 3), keepdim=True)
    cam = F.relu((weights * a).sum(dim=1, keepdim=True))
    cam = F.interpolate(cam, size=(CX_SIZE, CX_SIZE), mode='bilinear', align_corners=False)
    heat = None
    raw = cam[0, 0].detach().cpu().numpy().astype(np.float32)
    if not np.isfinite(raw).all():
        audit = {'status': 'HIDE', 'reason': 'CAM_INVALID'}
    elif float(raw.max()) <= 1e-12:
        audit = {'status': 'HIDE', 'reason': 'CAM_ZERO'}
    else:
        heat = gaussian_filter(raw, sigma=CAM_SIGMA).astype(np.float32)
        vmax, vmin = (float(heat.max()), float(heat.min()))
        if vmax <= 1e-12 or (vmax - vmin) / max(vmax, 1e-12) < 0.01:
            audit = {'status': 'HIDE', 'reason': 'CAM_FLAT'}
        else:
            heat = np.maximum(heat, 0) / max(vmax, 1e-12)
            audit = audit_gradcam(heat)
    return (heat if audit['status'] in ('SHOW', 'REVIEW') else None), audit


def _overlay(img, heat):
    base = np.asarray(img, dtype=np.float32) / 255.0
    color = plt.get_cmap('jet')(heat)[..., :3]
    alpha = (CAM_ALPHA * heat)[..., None]
    return Image.fromarray(np.uint8(np.clip((1 - alpha) * base + alpha * color, 0, 1) * 255))


def _cx_maps(image, targets, *, followup=None):
    """A separate class gradient for each target, sharing one forward pass."""
    rt = load_cxformer()
    img, x = _cx_input(image, rt)
    saved = []
    def capture(module, inputs, output):
        saved.append(output[0] if isinstance(output, (tuple, list)) else output)
    handle = rt['layer'].register_forward_hook(capture)
    try:
        with torch.enable_grad():
            with torch.autocast('cuda', dtype=torch.float16, enabled=_DEVICE.type == 'cuda'):
                logits = rt['model'](x)
            if len(saved) != 1 or not saved[0].requires_grad:
                raise RuntimeError('Grad-CAM 중간 활성화 누락')
            a = _patches(saved[0].detach(), rt)
            layers = []
            for index, target in enumerate(targets):
                try:
                    grad, = torch.autograd.grad(logits[0, LABELS.index(target)], saved[0],
                                                retain_graph=index + 1 < len(targets))
                    heat, audit = _audited_heat(a, grad.detach(), rt)
                    boxes, box_mode, box_issue = [], None, None
                    if heat is not None:
                        try:
                            from .cam_boxes import display_boxes
                            boxes, box_mode = display_boxes(
                                heat, held=audit['status'] == 'REVIEW', followup=target == followup)
                            if not boxes:
                                box_issue = 'NO_CLUSTER'
                        except Exception as exc:
                            # Optional box detection must not invalidate the CAM or the scores.
                            box_issue = 'BOX_ERROR'
                            warnings.warn(f'Grad-CAM boxes skipped ({type(exc).__name__})')
                    else:
                        box_issue = audit['reason']
                    # REVIEW coordinates are kept, but the heat must never enter the
                    # regular overlays, the overview or the primary explanation.
                    if audit['status'] != 'SHOW':
                        heat = None
                    # Retried coordinates are for display only. Do not feed a
                    # border or hotspot retry into the textual explanation.
                    layers.append(dict(label=target, audit=audit, boxes=boxes, heat=heat,
                                       box_mode=box_mode, box_issue=box_issue,
                                       region=boxes[0]['region'] if boxes and not box_mode else cam_region(heat)))
                except (ValueError, RuntimeError, IndexError) as exc:
                    warnings.warn(f'{target} Grad-CAM 생략 ({type(exc).__name__})')
                    layers.append(dict(label=target, audit=dict(status='HIDE', reason='CAM_EXCEPTION'),
                                       boxes=[], heat=None, region=''))
            return logits[0].float().detach().cpu().numpy(), img, layers
    finally:
        handle.remove()
        saved.clear()


def cxformer_predict(image, cam_target=None):
    if cam_target is None:
        rt = load_cxformer()
        _, x = _cx_input(image, rt)
        with torch.inference_mode():
            logits = rt['model'](x)[0].float().cpu().numpy()
        return (logits, None, '', {'status': 'HIDE', 'reason': 'NOT_REQUESTED'})
    if cam_target not in LABELS:
        raise ValueError('Grad-CAM 대상 질환 라벨이 유효하지 않습니다.')
    logits, img, layers = _cx_maps(image, [cam_target])
    layer = layers[0]
    rendered = _overlay(img, layer['heat']) if layer['heat'] is not None else None
    return logits, rendered, layer['region'], layer['audit']


def _display_overlays(image, targets, *, extra_target=None, followup=None):
    _, img, layers = _cx_maps(image, targets, followup=followup)
    # A below-threshold question has its own gradient. Its coordinates are
    # display-only and must never influence a positive map or the explanation.
    for layer in layers:
        if layer['label'] == extra_target:
            layer['heat'] = None
    visible = [layer for layer in layers if layer['heat'] is not None]
    # The overview uses the strongest normalised activation at each pixel.
    # Never use this composite to assign a box to an individual finding.
    combined = None
    if len(visible) > 1:
        combined = _overlay(img, np.maximum.reduce([layer['heat'] for layer in visible]))
    for layer in layers:
        heat = layer.pop('heat')
        layer['overlay'] = _overlay(img, heat) if heat is not None else None
    if len(visible) == 1:
        combined = visible[0]['overlay']
    # Non-evidence boxes share a single aligned, uncoloured 518px crop.
    review_base = img if any(l['overlay'] is None and l['boxes'] for l in layers) else None
    return layers, combined, review_base


def densenet_predict(image):
    rt = load_densenet()
    if rt['transform'] is None:
        rt['transform'] = _dense_transform(DENSENET_PREPROCESS_NAME, rt['channels'])
    x = rt['transform'](image).unsqueeze(0).to(_DEVICE)
    with torch.inference_mode():
        logits = rt['model'](x)[0].float().cpu().numpy()
    return logits

def _dense_transform(name, channels):
    m = re.fullmatch('(resize|fit|centercrop|pad)(\\d+)_(bilinear|bicubic|nearest)_(imagenet|raw|half)', name)
    if m is None:
        raise ValueError(f'DenseNet 전처리명 오류: {name}')
    policy, size, interp, norm = (m.group(1), int(m.group(2)), m.group(3), m.group(4))
    method = {'bilinear': Image.Resampling.BILINEAR, 'bicubic': Image.Resampling.BICUBIC, 'nearest': Image.Resampling.NEAREST}[interp]
    means = {'imagenet': (0.485, 0.456, 0.406), 'raw': (0.0, 0.0, 0.0), 'half': (0.5, 0.5, 0.5)}[norm]
    stds = {'imagenet': (0.229, 0.224, 0.225), 'raw': (1.0, 1.0, 1.0), 'half': (0.5, 0.5, 0.5)}[norm]
    mean = np.asarray(means[:channels], dtype=np.float32).reshape(1, 1, channels)
    std = np.asarray(stds[:channels], dtype=np.float32).reshape(1, 1, channels)

    def t(image):
        im = image.convert('L' if channels == 1 else 'RGB')
        if policy == 'resize':
            im = im.resize((size, size), resample=method)
        elif policy == 'fit':
            im = ImageOps.fit(im, (size, size), method=method)
        elif policy == 'pad':
            im = ImageOps.pad(im, (size, size), method=method, color=0)
        else:
            short = round(size * 256 / 224)
            w, h = im.size
            ratio = short / min(w, h)
            w2, h2 = (round(w * ratio), round(h * ratio))
            im = im.resize((w2, h2), resample=method)
            im = im.crop(((w2 - size) // 2, (h2 - size) // 2, (w2 + size) // 2, (h2 + size) // 2))
        a = np.asarray(im, dtype=np.float32) / 255.0
        if channels == 1:
            a = a[:, :, None]
        a = (a - mean) / std
        return torch.from_numpy(a.transpose(2, 0, 1).copy())
    return t

def _open_xray(image_input):
    if isinstance(image_input, Image.Image):
        image = image_input.copy()
    elif isinstance(image_input, (str, Path)):
        with Image.open(image_input) as raw:
            image = ImageOps.exif_transpose(raw).convert('RGB')
    elif isinstance(image_input, (bytes, bytearray, memoryview)):
        if len(image_input) > MAX_UPLOAD_BYTES:
            raise ValueError('이미지 크기는 20MB 이하여야 합니다.')
        with Image.open(io.BytesIO(bytes(image_input))) as raw:
            image = ImageOps.exif_transpose(raw).convert('RGB')
    else:
        raise TypeError('이미지 입력은 PIL.Image, 파일 경로 또는 이미지 bytes여야 합니다.')
    if not (80 <= image.width <= 12000 and 80 <= image.height <= 12000):
        raise ValueError('X-ray 이미지의 해상도를 확인하세요.')
    return image.convert('RGB')

def analyze_xray(image_input, question, show_cam=SHOW_CAM):
    check_runtime_config()
    image = _open_xray(image_input)
    info = interpret_query(question)
    thresholds = load_calibration()['thresholds']
    dense_logits = densenet_predict(image)
    cx_logits, _, _, _ = cxformer_predict(image)
    scores_array = get_model_scores(cx_logits, dense_logits)
    if scores_array.shape != (len(LABELS),):
        raise ValueError('여섯 질환 점수 길이 불일치')
    target = choose_followup_target(info, scores_array, thresholds)
    if target and not (QUANT_POOLS.get(target) or QUAL_POOLS.get(target)):
        target = None
    targets = [d for i, d in enumerate(LABELS) if show_cam and scores_array[i] >= thresholds[d]]
    targets.sort(key=lambda d: -float(scores_array[LABELS.index(d)]))
    wanted = choose_cam_target(info, scores_array, thresholds) if targets else None
    extra_target = target if show_cam and target and target not in targets else None
    if extra_target:
        targets.append(extra_target)
    review_base = None
    cam_target, cam_overlay, region, layers, combined = None, None, '', [], None
    cam_meta = {'status': 'HIDE', 'reason': 'NO_POSITIVE_OR_NOT_REQUESTED'}
    if targets:
        try:
            layers, combined, review_base = _display_overlays(image, targets, extra_target=extra_target, followup=target)
            visible = [layer for layer in layers if layer['overlay'] is not None]
            if visible:
                primary = next((layer for layer in visible if layer['label'] == wanted), visible[0])
                cam_target, cam_overlay = primary['label'], primary['overlay']
                region, cam_meta = primary['region'], primary['audit']
            elif any(l['audit']['status'] == 'REVIEW' and l['boxes'] for l in layers):
                cam_meta = next(l['audit'] for l in layers if l['audit']['status'] == 'REVIEW' and l['boxes'])
            elif review_base is not None:
                cam_meta = {'status': 'FOLLOWUP', 'reason': 'FOLLOWUP_ONLY'}
            else:
                cam_meta = next((l['audit'] for l in layers if l['audit']['status'] == 'REVIEW'),
                                {'status': 'HIDE', 'reason': 'NO_USABLE_MAP'})
        except Exception as exc:
            # Discard partially generated layers together to preserve frame ordering.
            cam_target, cam_overlay, region, layers, combined, review_base = None, None, '', [], None, None
            warnings.warn(f'Grad-CAM 생략, 분류 결과 유지 ({type(exc).__name__})')
            cam_meta = {'status': 'HIDE', 'reason': 'CAM_EXCEPTION'}
    result = {'query_info': info, 'scores': {d: float(scores_array[i]) for i, d in enumerate(LABELS)}, 'thresholds': thresholds.copy(), 'cam_target': cam_target, 'cam_region': region, 'cam_overlay': cam_overlay, 'cam_status': cam_meta['status'], 'cam_reason': cam_meta['reason'], 'cam_audit': cam_meta, 'original_image': image, 'followup_target': target, 'followup_records': []}
    result['cam_layers'] = layers
    result['cam_overview'] = combined
    result['cam_review_base'] = review_base
    result['answer'] = build_answer(result, ask_followup=bool(target))
    return result

def report_as_json_data(report):
    keys = ('query_info', 'scores', 'thresholds', 'cam_target', 'cam_region', 'cam_status', 'cam_reason', 'followup_target', 'followup_records', 'answer')
    return {key: report.get(key) for key in keys}
