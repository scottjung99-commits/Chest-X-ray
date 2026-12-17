"""Display-only regions on a 518 x 518 CXformer heatmap, never disease decisions."""
import numpy as np
from scipy import ndimage
from .rules import _off_target_mask


def activation_boxes(heat, *, review=False, hotspots=False):
    """Bound genuine connected activation regions, never inferred anatomy.

    A REVIEW map may peak at the very edge that triggered the audit. Retain
    that location for a warning box only. Size, contrast and finite-value
    checks still apply. HIDE inputs must never reach this function.
    """
    heat = np.asarray(heat, dtype=np.float32)
    if heat.ndim != 2 or heat.size == 0 or not np.isfinite(heat).all():
        return []
    peak = float(heat.max())
    if peak <= 1e-10 or float(heat.std()) < peak * 0.01:
        return []
    # Only the yellow display can retry on the smaller set of hotspots
    # already used by audit_gradcam. Never lower the activation cut-off.
    cutoff = peak * 0.65
    if review and hotspots:
        cutoff = max(cutoff, float(np.quantile(heat, 0.95)))
    mask = heat >= cutoff
    if mask.mean() > 0.40:
        return []
    h, w = heat.shape
    outside = None if review else _off_target_mask(heat.shape)
    components, _ = ndimage.label(mask, structure=np.ones((3, 3), dtype=np.uint8))
    candidates = []
    for i, crop in enumerate(ndimage.find_objects(components), start=1):
        ys, xs = crop
        local = components[crop] == i
        if local.sum() < 0.003 * heat.size or (outside is not None and outside[crop][local].mean() >= 0.25):
            continue
        if (xs.stop - xs.start) * (ys.stop - ys.start) > 0.5 * heat.size:
            continue
        values = np.where(local, heat[crop], 0)
        py, px = np.unravel_index(values.argmax(), values.shape)
        if outside is not None and outside[ys.start + py, xs.start + px]:
            continue
        cy, cx = ndimage.center_of_mass(values)
        col = min(2, int((xs.start + cx) * 3 / w))
        row = min(2, int((ys.start + cy) * 3 / h))
        region = ('화면 왼쪽', '화면 중앙', '화면 오른쪽')[col] + ' ' + ('위쪽', '가운데', '아래쪽')[row]
        box = dict(x=xs.start, y=ys.start, w=xs.stop-xs.start, h=ys.stop-ys.start, region=region)
        candidates.append((float((values ** 2).sum()), box))
    candidates.sort(key=lambda item: -item[0])
    return [box for mass, box in candidates[:2] if mass >= 0.15 * candidates[0][0]]


def display_boxes(heat, *, held, followup):
    """Return display coordinates and the reason for a yellow-only retry."""
    boxes = activation_boxes(heat, review=held)
    if boxes or not (held or followup):
        return boxes, None
    # A map can pass its global audit while every connected component
    # fails the local border check. Keep those coordinates yellow only.
    if not held:
        boxes = activation_boxes(heat, review=True)
        if boxes:
            return boxes, 'EDGE'
    boxes = activation_boxes(heat, review=True, hotspots=True)
    return (boxes, 'HOTSPOT') if boxes else ([], None)
