from __future__ import annotations

import cv2
import numpy as np

from backend.floorplan import classes as C


def confusion(pred: np.ndarray, true: np.ndarray) -> np.ndarray:
    ok = true < C.NUM_CLASSES
    return np.bincount(true[ok].astype(np.int64) * C.NUM_CLASSES + pred[ok], minlength=C.NUM_CLASSES**2).reshape(C.NUM_CLASSES, -1)


def iou(cm: np.ndarray) -> np.ndarray:
    """정답과 예측에 모두 없는 클래스는 nan"""
    tp = np.diag(cm).astype(float)
    union = cm.sum(0) + cm.sum(1) - tp
    return np.divide(tp, union, out=np.full(len(tp), np.nan), where=union > 0)


def match_instances(pred: np.ndarray, true: np.ndarray, cls: int, min_px: int = 12, thr: float = 0.5) -> tuple[int, int, int]:
    """문·창을 개수로 센다: 연결 덩어리끼리 IoU가 thr 이상이면 맞힌 것. (tp, fp, fn)"""
    def parts(m):
        n, lab, stat, _ = cv2.connectedComponentsWithStats((m == cls).astype(np.uint8))
        return lab, {i: int(stat[i, cv2.CC_STAT_AREA]) for i in range(1, n) if stat[i, cv2.CC_STAT_AREA] >= min_px}
    lp, ap = parts(pred)
    lt, at = parts(true)
    both = (lp > 0) & (lt > 0)
    pairs, inter = np.unique(np.stack([lp[both], lt[both]]), axis=1, return_counts=True)
    tp = sum(1 for (p, t), n in zip(pairs.T.tolist(), inter.tolist()) if p in ap and t in at and n / (ap[p] + at[t] - n) >= thr)
    return tp, len(ap) - tp, len(at) - tp


def drawings(mask: np.ndarray) -> list[np.ndarray]:
    """떨어져 있는 도면 덩어리(층)들. vectorize와 같은 기준: 가장 큰 것의 20%를 넘는 것만, 큰 순서로."""
    used = ((mask > C.BACKGROUND) & (mask < C.NUM_CLASSES)).astype(np.uint8)
    _, lab, stat, _ = cv2.connectedComponentsWithStats(cv2.dilate(used, np.ones((5, 5), np.uint8)))
    area = stat[1:, cv2.CC_STAT_AREA]
    return [lab == i + 1 for i in np.argsort(-area) if area[i] > 0.2 * area.max()]


def true_rooms(true: np.ndarray, min_px: int = 200) -> list[np.ndarray]:
    """정답 방: 벽·문·창으로 완전히 둘러싸인 영역. 벽 없이 바깥과 트인 공간(카포트 등)은 세지 않는다."""
    solid = cv2.morphologyEx(np.isin(true, (C.WALL, C.DOOR, C.WINDOW)).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    free = cv2.copyMakeBorder(1 - solid, 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=1)
    n, lab, stat, _ = cv2.connectedComponentsWithStats(free, connectivity=4)
    outside, lab = lab[0, 0], lab[1:-1, 1:-1]
    inside = np.isin(true, (C.ROOM, C.STAIRS, C.FIXTURE))
    share = np.bincount(lab[inside], minlength=n) / np.maximum(1, np.bincount(lab.ravel(), minlength=n))
    return [lab == i for i in range(1, n) if i != outside and stat[i, cv2.CC_STAT_AREA] >= min_px and share[i] >= 0.4]


def match_rooms(found: list[np.ndarray], true: list[np.ndarray], thr: float = 0.5) -> tuple[int, int, int]:
    """방을 개수로 센다. 합쳐지거나 빠진 방은 틀린 것이 된다. (tp, fp, fn)"""
    left, tp = list(found), 0
    for t in true:
        best = max(((r & t).sum() / (r | t).sum() for r in left), default=0)
        if best >= thr:
            left.pop(int(np.argmax([(r & t).sum() / (r | t).sum() for r in left])))
            tp += 1
    return tp, len(found) - tp, len(true) - tp


def f1(tp: int, fp: int, fn: int) -> float:
    return 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else float("nan")
