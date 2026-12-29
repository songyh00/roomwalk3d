"""무작위 직각 평면도. 데이터를 받기 전 학습 코드 점검과, 정답 좌표를 아는 벡터화 시험에 쓴다.
성능 수치를 주장하는 용도가 아니다: 실제 도면보다 훨씬 단순하다."""
from __future__ import annotations

import cv2
import numpy as np

from . import classes as C


def random_plan(rng: np.random.Generator) -> dict:
    """반환 단위는 m. rooms=(x0,y0,x1,y1) 안쪽 면, walls=(axis,c,a,b,t), openings=(cls,wall,a,b)"""
    W, H = rng.uniform(4.5, 11), rng.uniform(4, 9)
    to, ti = rng.uniform(0.14, 0.25), rng.uniform(0.09, 0.14)
    rooms = [(0.0, 0.0, W, H)]
    walls = [(0, -to / 2, -to / 2, W + to / 2, to), (0, H + to / 2, -to / 2, W + to / 2, to),
             (1, -to / 2, -to / 2, H + to / 2, to), (1, W + to / 2, -to / 2, H + to / 2, to)]
    doors: list[tuple] = []
    for _ in range(int(rng.integers(0, 6))):
        i = int(np.argmax([(r[2] - r[0]) * (r[3] - r[1]) for r in rooms]))
        x0, y0, x1, y1 = rooms[i]
        axis = 1 if x1 - x0 > y1 - y0 else 0
        lo, hi = (x0, x1) if axis == 1 else (y0, y1)
        a, b = (y0, y1) if axis == 1 else (x0, x1)
        if hi - lo < 3.4:
            break
        for _ in range(20):
            c = rng.uniform(lo + 1.5, hi - 1.5)
            # 기존 문을 막거나 다른 벽과 어중간하게 어긋나지 않는 자리만
            if all(not (d[0] != axis and abs(d[1] - (a if abs(d[1] - a) < abs(d[1] - b) else b)) < 0.2 and d[2] - 0.2 < c < d[3] + 0.2) for d in doors) \
                    and all(w[0] != axis or abs(w[1] - c) > 0.5 for w in walls):
                break
        else:
            break
        walls.append((axis, c, a - ti / 2, b + ti / 2, ti))
        w = rng.uniform(0.65, 0.9)
        s = rng.uniform(a + 0.15, b - w - 0.15)
        doors.append((axis, c, s, s + w, len(walls) - 1))
        rooms[i:i + 1] = [(x0, y0, c - ti / 2, y1), (c + ti / 2, y0, x1, y1)] if axis == 1 else [(x0, y0, x1, c - ti / 2), (x0, c + ti / 2, x1, y1)]
    openings = [(C.DOOR, d[4], d[2], d[3]) for d in doors]
    crossing = {k: [w[1] for w in walls[4:] if w[0] != walls[k][0]] for k in range(4)}

    def free(k: int, a: float, b: float) -> bool:
        return all(b < c - 0.2 or a > c + 0.2 for c in crossing[k]) and all(o[1] != k or b < o[2] - 0.15 or a > o[3] + 0.15 for o in openings)

    ent = int(rng.integers(0, 4))
    for cls, k, width in [(C.DOOR, ent, 0.9)] + [(C.WINDOW, int(rng.integers(0, 4)), rng.uniform(0.8, 2.2)) for _ in range(5)]:
        for _ in range(60):
            a = rng.uniform(0.2, max(0.21, (W if walls[k][0] == 0 else H) - width - 0.2))
            if free(k, a, a + width) and a + width < (W if walls[k][0] == 0 else H) - 0.15:
                openings.append((cls, k, a, a + width))
                break
    return dict(rooms=rooms, walls=walls, openings=openings, size=(W, H), area=W * H)


def render(plan: dict, ppm: float, rng: np.random.Generator, arcs: bool = False) -> tuple[np.ndarray, np.ndarray, float]:
    """(BGR 그림, 마스크, 여백 px). ppm = 1m당 픽셀"""
    m = 0.6 * ppm
    W, H = plan["size"]
    shape = (int(H * ppm + 2 * m), int(W * ppm + 2 * m))
    mask = np.zeros(shape, np.uint8)
    img = np.full((*shape, 3), int(rng.integers(235, 256)), np.uint8)
    p = lambda v: int(round(v * ppm + m))

    def fill(x0, y0, x1, y1, cls=None, color=None):
        xs, ys = slice(p(x0), p(x1)), slice(p(y0), p(y1))
        if cls is not None:
            mask[ys, xs] = cls
        if color is not None:
            img[ys, xs] = color

    for r in plan["rooms"]:
        fill(*r, C.ROOM, rng.integers(205, 256, 3))
        if rng.random() < 0.5:
            fw, fh = rng.uniform(0.4, 0.7, 2)
            fill(r[0], r[1], r[0] + fw, r[1] + fh, C.FIXTURE, (250, 250, 250))
            cv2.rectangle(img, (p(r[0]), p(r[1])), (p(r[0] + fw), p(r[1] + fh)), (90, 90, 90), 1)
        cx, cy = p((r[0] + r[2]) / 2), p((r[1] + r[3]) / 2)
        cv2.putText(img, "ROOM", (cx - 18, cy), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (70, 70, 70), 1, cv2.LINE_AA)
    dark = int(rng.integers(0, 120))
    for axis, c, a, b, t in plan["walls"]:
        fill(*((a, c - t / 2, b, c + t / 2) if axis == 0 else (c - t / 2, a, c + t / 2, b)), C.WALL, (dark,) * 3)
    for cls, k, a, b in plan["openings"]:
        axis, c, _, _, t = plan["walls"][k]
        fill(*((a, c - t / 2, b, c + t / 2) if axis == 0 else (c - t / 2, a, c + t / 2, b)), cls, (255, 255, 255))
        if cls == C.WINDOW:
            q0, q1 = ((p(a), p(c)), (p(b), p(c))) if axis == 0 else ((p(c), p(a)), (p(c), p(b)))
            cv2.line(img, q0, q1, (120, 120, 120), 1)
            continue
        inward = 1 if (c < 0 or k >= 4) else -1
        hx, hy = (p(a), p(c + inward * t / 2)) if axis == 0 else (p(c + inward * t / 2), p(a))
        r = int((b - a) * ppm)
        start = (0 if inward > 0 else -90) if axis == 0 else (0 if inward > 0 else 90)
        cv2.ellipse(img, (hx, hy), (r, r), 0, start, start + 90, (110, 110, 110), 1, cv2.LINE_AA)
        if arcs:
            cv2.ellipse(mask, (hx, hy), (r, r), 0, start, start + 90, C.DOOR, -1)
    return img, mask, m


def degrade(mask: np.ndarray, rng: np.random.Generator, strength: float = 1.0) -> np.ndarray:
    """모델 예측처럼 경계가 울퉁불퉁하고 작은 오분류가 있는 마스크로 만든다."""
    h, w = mask.shape
    f = lambda: cv2.GaussianBlur(rng.normal(size=(h, w)).astype(np.float32), (0, 0), 3) * 12 * strength
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    out = cv2.remap(mask, xx + f(), yy + f(), cv2.INTER_NEAREST, borderMode=cv2.BORDER_REPLICATE)
    for _ in range(int(12 * strength)):
        y, x, r = int(rng.integers(0, h)), int(rng.integers(0, w)), int(rng.integers(1, 5))
        cv2.circle(out, (x, y), r, int(rng.integers(0, C.NUM_CLASSES)), -1)
    return out
