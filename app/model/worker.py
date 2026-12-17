"""Offline JSON bridge. Scores are required, visualization is optional."""
import base64
import binascii
import io
import json
import os
import sys
from functools import lru_cache
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8', errors='strict', newline='\n')
sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
MAX_BYTES = 10 * 1024 * 1024
MAX_LINE = 4 * ((MAX_BYTES + 2) // 3) + 20000


@lru_cache(maxsize=1)
def load_runtime():
    import torch
    torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
    from raytalk_model.inference import analyze_xray
    from raytalk_model.constants import LABELS
    return analyze_xray, LABELS


def encode_png(image):
    if image is None:
        return ''
    out = io.BytesIO()
    image.save(out, format='PNG')
    return base64.b64encode(out.getvalue()).decode('ascii')


def visuals(report):
    # Match the overview and each numbered frame to the same ordered list.
    visible = [layer for layer in report['cam_layers'] if layer['overlay'] is not None]
    layers = [dict(label=layer['label'], region=layer['region'], boxes=layer['boxes'], boxMode=layer.get('box_mode'),
                   png=encode_png(layer['overlay']) if len(visible) > 1 else '') for layer in visible]
    # Check metadata separately, before attaching potentially large PNGs to the response.
    json.dumps([layer['boxes'] for layer in visible], allow_nan=False)
    return {'gradcam': encode_png(report['cam_overview']), 'camLayers': layers,
            'camTarget': report['cam_target'], 'camStatus': report['cam_status'],
            'camReason': report['cam_reason'], 'camRegion': report['cam_region']}


def analyze(payload):
    from PIL import Image, UnidentifiedImageError
    Image.MAX_IMAGE_PIXELS = 20_000_000
    try:
        content = base64.b64decode(payload['image'], validate=True)
        if not 0 < len(content) <= MAX_BYTES:
            return {'error': 'invalid_image'}
        with Image.open(io.BytesIO(content), formats=['PNG', 'JPEG']) as raw:
            if min(raw.size) < 80 or raw.width * raw.height > 20_000_000 or getattr(raw, 'n_frames', 1) != 1:
                return {'error': 'invalid_image'}
            raw.verify()
    except (ValueError, KeyError, OSError, SyntaxError, binascii.Error, UnidentifiedImageError, Image.DecompressionBombError):
        return {'error': 'invalid_image'}

    predict, labels = load_runtime()
    report = predict(content, payload.get('question') or '이 흉부 X-ray에 이상 소견이 있나요?')
    result = {'probabilities': [float(report['scores'][d]) for d in labels],
              'thresholds': [float(report['thresholds'][d]) for d in labels],
              'followupTarget': report['followup_target'], 'source': 'CheXpert_1125'}
    try:
        result.update(visuals(report))
    except Exception:
        result.update(gradcam='', camLayers=[], camTarget=None, camStatus='HIDE',
                      camReason='CAM_ENCODING_FAILED', camRegion='')
    # Keep the previous protocol intact for an older Node server.
    if payload.get('reviewBoxes') is True and report.get('cam_review_base') is not None:
        try:
            reviews = []
            for layer in report['cam_layers']:
                label = layer['label']
                if layer['overlay'] is not None or not layer['boxes']:
                    continue
                if report['scores'][label] < report['thresholds'][label]:
                    if payload.get('followupBoxes') is not True or label != report['followup_target']:
                        continue
                status = layer['audit']['status']
                if status == 'REVIEW':
                    reason = 'REVIEW'
                elif status == 'SHOW' and label == report['followup_target']:
                    reason = 'FOLLOWUP'
                else:
                    continue
                reviews.append(dict(label=label, boxes=layer['boxes'], reason=reason,
                                    boxMode=layer.get('box_mode')))
            if reviews:
                json.dumps(reviews, allow_nan=False)
                result.update(camReview=reviews, camReviewBase=encode_png(report['cam_review_base']))
        except Exception:
            # The primary scores and any SHOW maps remain usable independently.
            result.update(camReview=[], camReviewBase='')
    target = result['followupTarget']
    if target and not any(l['label'] == target and l['boxes']
                          for l in result['camLayers'] + result.get('camReview', [])):
        original = next((l for l in report.get('cam_layers', []) if l['label'] == target), None)
        if original is None:
            result['camIssue'] = 'CAM_MISSING'
        elif original.get('boxes'):
            result['camIssue'] = 'CAM_TRANSFER'
        else:
            result['camIssue'] = original.get('box_issue') or 'NO_CLUSTER'
    return result


def main():
    while line := sys.stdin.buffer.readline(MAX_LINE):
        if not line.endswith(b'\n'):
            return
        try:
            result = analyze(json.loads(line))
            response = json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':'))
        except Exception as exc:
            # Never echo images, user questions, file paths, or exception messages.
            if isinstance(exc, ModuleNotFoundError):
                code = 'source_missing' if (exc.name or '').startswith('raytalk_model') else 'package_missing'
            elif isinstance(exc, (ImportError, OSError)) and not isinstance(exc, FileNotFoundError):
                code = 'runtime_load'
            elif isinstance(exc, FileNotFoundError):
                code = 'file_missing'
            elif isinstance(exc, MemoryError) or 'out of memory' in str(exc).lower():
                code = 'memory'
            elif isinstance(exc, (ValueError, KeyError)):
                code = 'model_config'
            else:
                code = 'model_error'
            response = json.dumps({'error': code})
        sys.stdout.buffer.write(response.encode('ascii') + b'\n')
        sys.stdout.buffer.flush()


if __name__ == '__main__':
    main()
