"""7클래스 마스크 -> Scene JSON v1.2

    python -m backend.floorplan.vectorize mask.png --area 19.8 --out scene.json --overlay overlay.png

순서
  1) 벽|문|창을 한 덩어리로 보고 수평·수직 띠를 찾아 중심선과 두께를 구한다.
  2) 벽 끝을 직교하는 벽의 중심선에 맞추고, 놓친 직각 조각을 되살린 뒤, 끊긴 곳은 필요한 만큼만 이어 붙인다.
     벽 없이 바깥으로 넓게 트인 '방'은 집 밖으로 보고 빼되 경고를 남긴다(report.outside_room, broken_room).
  3) 벽으로 둘러싸인 면을 방으로 삼는다(그래서 방 폴리곤이 항상 벽 안쪽 면과 일치한다).
  4) 문·창 픽셀을 벽 방향으로 투영해 위치와 폭을 구한다.
  5) 전용면적 또는 실측 치수로 m 단위로 바꾼다.
수평·수직 벽만 지원한다. 기울어진 벽은 버려지며 report.wall_coverage가 낮아진다.
"""
from __future__ import annotations

import argparse
import json
from dataclasses import asdict, dataclass, field
from pathlib import Path

import cv2
import numpy as np
from shapely import box, unary_union
from shapely.geometry import Point, Polygon

from . import classes as C
from .validate import validate_scene

WINDOW_SILL, WINDOW_HEIGHT, DOOR_HEIGHT, CEILING = 0.9, 1.3, 2.0, 2.3
# 벽 두께 t에 대한 배수. CubiCasa5K val에서 맞췄다
MIN_ROOM = 8.0  # 방의 최소 면적(t²). 크면 화장실·다용도실이 빠진다
GAP = 6.0  # 이보다 좁은 틈으로 바깥과 이어진 방은 '벽이 끊긴 방', 넓게 트였으면 '집 바깥'으로 본다


class VectorizeError(ValueError):
    """도면에서 닫힌 방을 하나도 찾지 못했다. 사용자가 직접 그려야 한다(Plan B)."""


@dataclass
class Seg:
    """축에 평행한 벽. axis=0이면 수평. c=고정 좌표(중심선), a~b=진행 방향 범위, t=두께 (px)"""
    axis: int
    c: float
    a: float
    b: float
    t: float
    ends: list[bool] = field(default_factory=lambda: [False, False])  # 다른 벽에 붙었는지

    @property
    def length(self) -> float:
        return self.b - self.a

    def rect(self, grow: float = 0.0):
        h = self.t / 2
        lo, hi = self.a - grow, self.b + grow
        return box(lo, self.c - h, hi, self.c + h) if self.axis == 0 else box(self.c - h, lo, self.c + h, hi)

    def point(self, s: float, side: float = 0.0) -> tuple[float, float]:
        """진행 방향 s, 옆으로 side만큼 떨어진 점의 (x, y)"""
        return (s, self.c + side) if self.axis == 0 else (self.c + side, s)


@dataclass
class Report:
    origin_px: tuple[float, float] = (0, 0)
    m_per_px: float = 0
    wall_thickness_px: float = 0
    wall_coverage: float = 0  # 벽·문·창 픽셀 중 벡터 벽이 설명하는 비율
    room_coverage: float = 0  # 방 픽셀 중 닫힌 방으로 잡힌 비율
    outside_room: float = 0  # 방으로 예측됐지만 바깥으로 넓게 트여 집 밖으로 보고 뺀 비율. room_coverage의 분모에 없다
    broken_room: float = 0  # 벽의 좁은 틈으로 바깥과 이어진 방 중 끝내 닫지 못한 비율. room_coverage의 분모에 있다
    median_door_m: float | None = None
    warnings: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- 벽
def _clean(barrier: np.ndarray) -> np.ndarray:
    m = cv2.medianBlur(barrier.astype(np.uint8), 3)
    return cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))


def _thickness(barrier: np.ndarray) -> tuple[float, float]:
    """(보통 벽 두께, 두꺼운 벽 두께). 거리 변환의 능선 값은 두께의 절반이다."""
    d = cv2.distanceTransform(cv2.copyMakeBorder(barrier, 1, 1, 1, 1, cv2.BORDER_CONSTANT), cv2.DIST_L2, 5)
    ridge = (d >= cv2.dilate(d, np.ones((3, 3), np.uint8)) - 1e-3) & (d >= 1)
    if not ridge.any():
        raise VectorizeError("벽 픽셀이 없습니다")
    v = 2 * d[ridge] - 1
    return max(2.0, float(np.median(v))), max(2.0, float(np.percentile(v, 90)))


def _bands(mask: np.ndarray, min_len: float, tol: float, squat: float = 0.9) -> list[tuple[float, float, float, float]]:
    """수평 띠를 (중심 y, x0, x1, 두께)로. 열마다 세로 구간을 구해 위아래 경계가 비슷한 것끼리 잇는다."""
    pad = np.zeros((mask.shape[0] + 2, mask.shape[1]), np.int8)
    pad[1:-1] = mask
    diff = np.diff(pad, axis=0)
    xs, tops = np.nonzero(diff.T == 1)
    _, bots = np.nonzero(diff.T == -1)
    done, live = [], []
    for x, top, bot in zip(xs.tolist(), tops.tolist(), bots.tolist()):
        keep = []
        for tr in live:
            (keep if x - tr["x1"] <= 2 else done).append(tr)
        live = keep
        best = None
        for tr in live:
            if tr["x1"] == x:
                continue
            e = abs(tr["top"] / tr["n"] - top) + abs(tr["bot"] / tr["n"] - bot)
            if e <= 2 * tol and (best is None or e < best[0]):
                best = (e, tr)
        if best:
            tr = best[1]
            tr["top"] += top; tr["bot"] += bot; tr["n"] += 1; tr["x1"] = x
        else:
            live.append(dict(top=top, bot=bot, n=1, x0=x, x1=x))
    out = []
    for tr in done + live:
        top, bot, length = tr["top"] / tr["n"], tr["bot"] / tr["n"], tr["x1"] + 1 - tr["x0"]
        if length >= min_len and bot - top < squat * length:
            out.append(((top + bot) / 2, float(tr["x0"]), float(tr["x1"] + 1), bot - top))
    return out


def _merge(segs: list[Seg], t: float) -> list[Seg]:
    """같은 직선 위의 조각을 잇는다. 창 부분만 얇게 칠해진 벽도 한 벽이 된다."""
    segs = sorted(segs, key=lambda s: (s.axis, s.a))
    changed = True
    while changed:
        changed = False
        for i, p in enumerate(segs):
            for j in range(i + 1, len(segs)):
                q = segs[j]
                if p.axis != q.axis or abs(p.c - q.c) > 0.6 * t or max(p.a, q.a) - min(p.b, q.b) > 1.2 * t:
                    continue
                w = p.length + q.length
                thick = p if p.length >= q.length else q
                segs[i] = Seg(p.axis, (p.c * p.length + q.c * q.length) / w, min(p.a, q.a), max(p.b, q.b), thick.t)
                del segs[j]
                changed = True
                break
            if changed:
                break
    return segs


def _align(segs: list[Seg], t: float) -> None:
    """거의 같은 선 위에 있는 벽들의 중심선을 맞춘다(방마다 1~2px씩 어긋나는 것 방지)."""
    for axis in (0, 1):
        group: list[Seg] = []
        for s in [*sorted((s for s in segs if s.axis == axis), key=lambda s: s.c), None]:
            if s and (not group or s.c - group[0].c <= 0.4 * t):
                group.append(s)
                continue
            if group:
                c = float(np.average([g.c for g in group], weights=[g.length for g in group]))
                for g in group:
                    g.c = c
            group = [s] if s else []


def _join(segs: list[Seg], t: float, reach: float) -> None:
    """벽 끝을 직교하는 벽의 중심선에 붙인다. reach는 추가로 늘릴 수 있는 거리."""
    for s in segs:
        for k in (0, 1):
            if s.ends[k]:
                continue
            end = s.b if k else s.a
            best = None
            for o in segs:
                if o.axis == s.axis or not (o.a - o.t / 2 - t <= s.c <= o.b + o.t / 2 + t):
                    continue
                gap = (o.c - end) if k else (end - o.c)  # 양수 = 벽까지 모자란 거리
                if -(o.t / 2 + t) <= gap <= o.t / 2 + max(0.8 * t, reach) and (best is None or abs(gap) < abs(best[0])):
                    best = (gap, o.c)
            if best:
                if k:
                    s.b = best[1]
                else:
                    s.a = best[1]
                s.ends[k] = True


def extract_walls(barrier: np.ndarray, t: float, t_hi: float) -> list[Seg]:
    n = max(5, int(round(1.5 * t_hi)))
    tol = max(1.5, 0.35 * t)
    # 진행 방향으로만 메운 뒤 깎는다: 경계가 1~2px 울퉁불퉁해도 띠가 끊기지 않는다
    g = max(3, n // 2)
    h = cv2.morphologyEx(cv2.morphologyEx(barrier, cv2.MORPH_CLOSE, np.ones((1, g), np.uint8)), cv2.MORPH_OPEN, np.ones((1, n), np.uint8))
    v = cv2.morphologyEx(cv2.morphologyEx(barrier, cv2.MORPH_CLOSE, np.ones((g, 1), np.uint8)), cv2.MORPH_OPEN, np.ones((n, 1), np.uint8))
    segs = [Seg(0, *b) for b in _bands(h, n, tol)] + [Seg(1, *b) for b in _bands(v.T, n, tol)]
    segs = _merge(segs, t)
    _align(segs, t)
    return segs


def _slanted(part: np.ndarray, t: float) -> bool:
    """윤곽선의 절반 가까이가 기울어져 있는가. 외접 사각형의 각도로 재면 ㄱ자 벽도 45도로 나와 쓸 수 없다."""
    straight = slanted = 0.0
    for c in cv2.findContours(part, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0]:
        q = cv2.approxPolyDP(c, max(1.5, 0.25 * t), True)[:, 0].astype(float)
        d = np.abs(np.roll(q, -1, axis=0) - q)
        length = np.hypot(*d.T)
        off = np.degrees(np.arctan2(d.min(axis=1), d.max(axis=1))) > 7  # 가까운 축에서 벗어난 각도
        long = length > t  # 모서리가 뭉개진 짧은 변은 세지 않는다
        slanted += length[off & long].sum()
        straight += length[~off & long].sum()
    return slanted > 0.4 * (slanted + straight)


def _recover(barrier: np.ndarray, segs: list[Seg], t: float) -> list[Seg]:
    """벽 픽셀인데 어느 벽에도 들어가지 못한 직각 조각(짧은 벽, 두께가 바뀌는 곳, 어긋난 이음새)을 찾는다.
    기울어진 조각은 계단 모양으로 흉내 내지 않고 버린다."""
    lost = barrier.astype(np.uint8).copy()
    for s in segs:
        x0, y0, x1, y1 = (int(round(v)) for v in s.rect().bounds)
        lost[max(0, y0 - 1):max(0, y1 + 1), max(0, x0 - 1):max(0, x1 + 1)] = 0
    lost = cv2.morphologyEx(lost, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    n, lab, stat, _ = cv2.connectedComponentsWithStats(lost)
    out: list[Seg] = []
    for i in range(1, n):
        x, y, w, h, area = stat[i].tolist()
        if area < 0.8 * t * t:
            continue
        part = (lab[y:y + h, x:x + w] == i).astype(np.uint8)
        if area < 0.75 * w * h and _slanted(part, t):
            continue
        if area >= 0.75 * w * h:
            out.append(Seg(0, y + h / 2, x, x + w, h) if w >= h else Seg(1, x + w / 2, y, y + h, w))
            continue
        k = max(3, int(round(t)))
        for axis, view, ox, oy in ((0, part, x, y), (1, part.T, y, x)):
            band = cv2.morphologyEx(view.copy(), cv2.MORPH_OPEN, np.ones((1, k), np.uint8))
            for c, a, b, th in _bands(band, k, max(1.5, 0.35 * t), 1.2):  # 기둥처럼 네모난 덩어리도 받는다
                out.append(Seg(axis, c + oy, a + ox, b + ox, th))
                view[max(0, int(c - th / 2)):int(c + th / 2) + 1, int(a):int(b)] = 0  # 다른 축에서 또 찾지 않게
    for s in out:  # 벽과 맞닿는 이음새를 덮는다
        s.a, s.b, s.t = s.a - 0.5 * t, s.b + 0.5 * t, s.t + 2
    # 살짝 어긋난 평행한 벽 사이의 가는 틈. 그 자리가 실제로 벽 픽셀일 때만 짧은 벽으로 잇는다
    for i, p in enumerate(segs):
        for q in segs[i + 1:]:
            lo, hi = max(p.a, q.a), min(p.b, q.b)
            gap = abs(p.c - q.c) - (p.t + q.t) / 2
            if p.axis != q.axis or not 0 < gap <= t or not -0.5 * t <= hi - lo <= 3 * t:
                continue
            link = Seg(1 - p.axis, (lo + hi) / 2, min(p.c, q.c), max(p.c, q.c), max(0.5 * t, min(t, hi - lo)))
            x0, y0, x1, y1 = (max(0, int(round(v))) for v in link.rect().bounds)
            under = barrier[y0:y1, x0:x1]
            if under.size and under.mean() >= 0.7:
                out.append(link)
    return out


def _strip_arcs(mask: np.ndarray, t: float, t_hi: float) -> np.ndarray | None:
    """문 호까지 칠해진 마스크면, 벽 선 위의 문 자리만 남긴 장벽을 만든다. 호가 없으면 None."""
    door = (mask == C.DOOR).astype(np.uint8)
    n, lab, _, _ = cv2.connectedComponentsWithStats(door)
    d = cv2.distanceTransform(door, cv2.DIST_L2, 5)
    wall = cv2.distanceTransform(np.isin(mask, (C.WALL, C.WINDOW)).astype(np.uint8), cv2.DIST_L2, 5)
    reach = np.ones((2 * int(t) + 1,) * 2, np.uint8)
    fat = []
    for i in range(1, n):
        blob = lab == i
        if blob.sum() > t * t:  # 두꺼운 외벽 속의 문을 호로 착각하지 않도록 맞닿은 벽의 두께와도 비교한다
            beside = 2 * float(wall[cv2.dilate(blob.astype(np.uint8), reach) > 0].max())
            fat.append(2 * d[blob].max() > 1.8 * max(t_hi, min(beside, 2.5 * t_hi)))
    if not fat or np.mean(fat) < 0.3:
        return None
    solid = _clean(np.isin(mask, (C.WALL, C.WINDOW)))
    out = solid.copy()
    # 짧은 벽 토막에서도 출발할 수 있게 문 옆 벽은 최소 길이를 낮춰 찾는다
    n_min = max(4, int(round(1.1 * t)))
    for axis in (0, 1):
        s_v, d_v, o_v = (solid, door, out) if axis == 0 else (solid.T, door.T, out.T)
        kernel = np.ones((1, n_min), np.uint8)
        for c, x0, x1, th in _bands(cv2.morphologyEx(s_v.copy(), cv2.MORPH_OPEN, kernel), n_min, max(1.5, 0.35 * t)):
            y0, y1 = max(0, int(round(c - th / 2))), int(round(c + th / 2))
            if y1 - y0 < 1 or th > 1.5 * t_hi:
                continue
            is_door, is_wall = d_v[y0:y1].mean(axis=0) >= 0.5, s_v[y0:y1].mean(axis=0) >= 0.5
            x = int(x1)
            while x < len(is_door) and x < x1 + 0.5 * t and not is_door[x]:
                x += 1
            e = x
            while e < len(is_door) and is_door[e]:
                e += 1
            # 문이 끝나는 곳에 다시 벽이 있어야 벽 선 위의 문이다(호의 가장자리는 방으로 끝난다)
            if e - x >= 1.8 * t and is_wall[e:e + max(2, int(0.6 * t))].any():
                o_v[y0:y1, int(x1) - 1:e + 1] = 1
    return out


# ---------------------------------------------------------------- 방
def _fill(poly: Polygon, shape) -> np.ndarray:
    m = np.zeros(shape, np.uint8)
    cv2.fillPoly(m, [np.round(np.array(poly.exterior.coords)).astype(np.int32)], 1)
    return m.astype(bool)


def _open_rooms(barrier: np.ndarray, inside: np.ndarray, t: float) -> tuple[np.ndarray, np.ndarray]:
    """바깥과 이어진 방 픽셀을 (집 바깥, 벽이 끊긴 방)으로 나눈다. 벽을 부풀려 좁은 틈을 막았을 때 닫히면 끊긴 방이다."""
    def closed(b: np.ndarray) -> np.ndarray:
        free = cv2.copyMakeBorder((b == 0).astype(np.uint8), 1, 1, 1, 1, cv2.BORDER_CONSTANT, value=1)
        lab = cv2.connectedComponents(free, connectivity=4)[1]
        return ((free > 0) & (lab != lab[0, 0]))[1:-1, 1:-1]

    leaking = inside & (barrier == 0) & ~closed(barrier)
    if not leaking.any():
        return leaking, leaking
    kernel = np.ones((2 * int(round(GAP * t / 2)) + 1,) * 2, np.uint8)
    core = closed(cv2.dilate(barrier.astype(np.uint8), kernel)).astype(np.uint8)
    broken = leaking & (cv2.dilate(core, kernel) > 0)
    return leaking & ~broken, broken


def _faces(segs: list[Seg], inside: np.ndarray, min_area: float, outside: np.ndarray) -> tuple[list[Polygon], np.ndarray, float]:
    """벽으로 닫힌 면 중 방 픽셀이 충분한 것, 그 영역, 방 픽셀 중 설명된 비율(집 바깥은 분모에서 뺀다)."""
    walls = unary_union([s.rect() for s in segs])
    x0, y0, x1, y1 = walls.bounds
    rest = box(x0 - 5, y0 - 5, x1 + 5, y1 + 5).difference(walls)
    rooms, covered = [], np.zeros(inside.shape, bool)
    for g in getattr(rest, "geoms", [rest]):
        if g.bounds[0] < x0 - 1 or g.area < min_area:  # 바깥 면은 테두리에 닿는다
            continue
        m = _fill(g, inside.shape)
        if m.any() and inside[m].mean() >= 0.4:
            rooms.append(Polygon(g.exterior).simplify(0.5))
            covered |= m
    return rooms, covered, float((inside & covered).sum() / max(1, (inside & (covered | ~outside)).sum()))


# ---------------------------------------------------------------- 문·창
def _intervals(on: np.ndarray, max_gap: int, min_len: float) -> list[tuple[int, int]]:
    idx = np.flatnonzero(on)
    if not len(idx):
        return []
    parts = np.split(idx, np.flatnonzero(np.diff(idx) > max_gap + 1) + 1)
    return [(int(p[0]), int(p[-1]) + 1) for p in parts if p[-1] + 1 - p[0] >= min_len]


def _openings(mask: np.ndarray, s: Seg, t: float) -> list[dict]:
    """벽 띠 안에서 문·창 픽셀이 차지하는 구간. 문 호가 칠해져 있어도 벽 띠 밖이라 폭에 영향을 주지 않는다."""
    view = mask if s.axis == 0 else mask.T
    r0, r1 = max(0, int(round(s.c - s.t / 2))), min(view.shape[0], int(round(s.c + s.t / 2)) + 1)
    c0, c1 = max(0, int(round(s.a))), min(view.shape[1], int(round(s.b)))
    band = view[r0:r1, c0:c1]
    if band.size == 0:
        return []
    found = []
    for cls in (C.DOOR, C.WINDOW):
        frac = (band == cls).mean(axis=0)
        for a, b in _intervals(frac >= 0.3, max(2, int(0.4 * t)), 1.8 * t):
            found.append(dict(cls=cls, a=a + c0, b=b + c0, confidence=float(np.clip(frac[a:b].mean(), 0, 1))))
    found.sort(key=lambda o: o["b"] - o["a"], reverse=True)
    out: list[dict] = []
    for o in found:  # 겹치면 넓은 쪽을 남기고 나머지는 잘라 낸다
        for p in out:
            if o["a"] < p["b"] and p["a"] < o["b"]:
                if o["a"] < p["a"]:
                    o["b"] = p["a"]
                else:
                    o["a"] = p["b"]
        if o["b"] - o["a"] >= 1.8 * t:
            out.append(o)
    return out


def _swing_from_arc(mask: np.ndarray, s: Seg, o: dict) -> tuple[float, str] | None:
    """문 호까지 칠해진 마스크라면 열리는 쪽과 경첩을 읽는다. (옆 방향 부호, 'a'|'b')"""
    view = mask if s.axis == 0 else mask.T
    w = o["b"] - o["a"]
    best = None
    for sign in (1, -1):
        y0, y1 = sorted((s.c + sign * (s.t / 2 + 2), s.c + sign * (s.t / 2 + w)))
        zone = view[max(0, int(y0)):max(0, int(y1)), o["a"]:o["b"]] == C.DOOR
        if zone.size and zone.mean() > 0.12 and (best is None or zone.mean() > best[0]):
            xs = np.nonzero(zone)[1]
            best = (zone.mean(), sign, "a" if xs.mean() < zone.shape[1] / 2 else "b")
    return best and (best[1], best[2])


# ---------------------------------------------------------------- 조립
def net_area_px(rooms: list[Polygon], t_hi: float) -> float:
    """안목 면적: 방 + 방 사이 내벽. 외벽은 빠진다."""
    r = 0.75 * t_hi + 1
    return unary_union(rooms).buffer(r, join_style="mitre").buffer(-r, join_style="mitre").area


def vectorize(
    mask: np.ndarray,
    area_m2: float | None = None,
    reference: tuple[tuple[float, float], tuple[float, float], float] | None = None,
    door_m: float = 0.8,
    entrance_px: tuple[float, float] | None = None,
    name: str = "평면도",
) -> tuple[dict, Report]:
    """scale 우선순위: reference(실측 치수) > area_m2(전용면적) > 문 폭 중앙값을 door_m로 가정"""
    if mask.ndim != 2:
        raise ValueError("클래스 번호가 담긴 1채널 마스크가 필요합니다")
    rep = Report()
    if (area_m2 is not None and area_m2 <= 0) or (reference and reference[2] <= 0):
        raise ValueError("면적과 실측 치수는 0보다 커야 합니다")

    # 한 장에 층별 도면이 여러 개면 가장 큰 것만 쓴다
    used = ((mask > C.BACKGROUND) & (mask < C.NUM_CLASSES)).astype(np.uint8)
    n, lab, stat, _ = cv2.connectedComponentsWithStats(cv2.dilate(used, np.ones((5, 5), np.uint8)))
    if n < 2:
        raise VectorizeError("도면 픽셀이 없습니다")
    order = np.argsort(-stat[1:, cv2.CC_STAT_AREA]) + 1
    if len(order) > 1 and stat[order[1], cv2.CC_STAT_AREA] > 0.2 * stat[order[0], cv2.CC_STAT_AREA]:
        rep.warnings.append("도면이 여러 개 보여 가장 큰 것만 사용했습니다")
    mask = np.where(lab == order[0], mask, C.BACKGROUND).astype(np.uint8)

    barrier = _clean(np.isin(mask, (C.WALL, C.DOOR, C.WINDOW)))
    inside = np.isin(mask, (C.ROOM, C.STAIRS, C.FIXTURE))
    # 문 호가 칠해진 마스크에서 호가 벽 두께를 부풀리지 않도록 두께는 벽·창만으로 잰다
    t, t_hi = _thickness(_clean(np.isin(mask, (C.WALL, C.WINDOW))))
    rep.wall_thickness_px = round(t, 1)
    stripped = _strip_arcs(mask, t, t_hi)
    if stripped is not None:
        barrier = stripped
        inside |= mask == C.DOOR  # 호가 덮은 바닥도 방이다
    raw = extract_walls(barrier, t, t_hi)
    if not raw:
        raise VectorizeError("수평·수직 벽을 찾지 못했습니다")

    outside, broken = _open_rooms(barrier, inside, t)
    if outside.sum() > 0.7 * inside.sum():  # 벽을 거의 못 찾은 마스크다. 방을 바깥으로 몰아 점수를 부풀리지 않는다
        outside, broken = np.zeros_like(outside), outside | broken

    # 놓친 조각을 먼저 되살리고, 그래도 끊긴 벽은 방이 닫힐 만큼만 늘린다. 이득이 없으면 덜 고친 쪽을 쓴다.
    best = None
    for reach in (0.0, 3 * t, 7 * t):
        segs = [Seg(s.axis, s.c, s.a, s.b, s.t) for s in raw]
        _join(segs, t, 0.0)
        if reach:
            _join(segs, t, reach)
        segs = [s for s in segs if s.length > 0.5 * t]
        extra = _recover(barrier, segs, t)
        for some in ([], extra) if extra else ([],):
            rooms, covered, cover = _faces(segs + some, inside, MIN_ROOM * t * t, outside)
            if best is None or cover > best[3] + (0.005 if some and best[4] == reach else 0.03):
                best = (segs + some, rooms, covered, cover, reach, len(some))
    segs, rooms, covered, rep.room_coverage, reach, recovered = best
    if not rooms:
        raise VectorizeError("닫힌 방을 찾지 못했습니다")
    total = max(1, inside.sum())
    rep.outside_room = float((outside & ~covered).sum() / total)
    rep.broken_room = float((broken & ~covered).sum() / total)
    if reach:
        rep.warnings.append("끊긴 벽을 이어 붙였습니다. 벽 위치를 확인하세요")
    if recovered:
        rep.warnings.append(f"짧은 벽 조각 {recovered}개를 보충했습니다. 벽 위치를 확인하세요")
    if rep.broken_room >= 0.02:
        rep.warnings.append(f"벽이 끊겨 닫지 못한 방이 있습니다(방 영역의 {rep.broken_room:.0%}). 빠진 벽을 그려 주세요")
    if rep.outside_room >= 0.02:
        rep.warnings.append(f"벽 없이 바깥으로 트인 영역을 방에서 뺐습니다(방 영역의 {rep.outside_room:.0%}). 실제 방이라면 벽을 그려 주세요")
    if rep.room_coverage < 0.85:
        rep.warnings.append(f"방 영역의 {rep.room_coverage:.0%}만 인식했습니다. 빠진 방이나 벽이 있는지 확인하세요")

    union = unary_union(rooms)
    segs = [s for s in segs if s.rect(t).buffer(2).intersects(union)]  # 방과 닿지 않는 벽은 버린다
    painted = np.zeros(mask.shape, np.uint8)
    for s in segs:
        x0, y0, x1, y1 = s.rect(t / 2).bounds
        cv2.rectangle(painted, (round(x0) - 1, round(y0) - 1), (round(x1) + 1, round(y1) + 1), 1, -1)
    solid = np.isin(mask, (C.WALL, C.WINDOW))
    rep.wall_coverage = float(painted[solid].mean()) if solid.any() else 0.0
    if rep.wall_coverage < 0.85:
        rep.warnings.append(f"벽의 {rep.wall_coverage:.0%}만 직각 벽으로 표현됩니다. 기울어진 벽이 있을 수 있습니다")

    def room_at(p) -> int | None:
        return next((i for i, r in enumerate(rooms) if r.contains(Point(p))), None)

    # 큰 방부터. 다른 방 안에 들어 있는 방은 먼저 와야 '이 점이 어느 방인가'가 맞는다
    rooms.sort(key=lambda r: -r.area)
    rooms.sort(key=lambda r: -sum(o is not r and Polygon(o.exterior).contains(r.representative_point()) for o in rooms))

    ops = []
    for i, s in enumerate(segs):
        for o in _openings(mask, s, t):
            mid, off = (o["a"] + o["b"]) / 2, s.t / 2 + max(3.0, 0.8 * t)
            o.update(wall=i, neg=room_at(s.point(mid, -off)), pos=room_at(s.point(mid, off)))
            if o["neg"] is None and o["pos"] is None:
                continue
            ops.append(o)
    # 벡터에 반영되지 못한 문·창: 벽을 놓쳐 방이 합쳐졌다는 신호다
    explained = np.zeros(mask.shape, np.uint8)
    for o in ops:
        (x0, y0), (x1, y1) = segs[o["wall"]].point(o["a"], -t_hi), segs[o["wall"]].point(o["b"], t_hi)
        cv2.rectangle(explained, (int(x0), int(y0)), (int(x1), int(y1)), 1, -1)
    lost = 0
    for cls in (C.DOOR, C.WINDOW):
        n, lab, stat, _ = cv2.connectedComponentsWithStats(_clean(mask == cls))
        lost += sum(max(stat[i, 2], stat[i, 3]) >= 2.5 * t and not explained[lab == i].any() for i in range(1, n))
    if lost:
        rep.warnings.append(f"벽에 붙이지 못한 문·창이 {lost}개 있습니다. 빠진 벽이 있는지 확인하세요")
    doors = [o for o in ops if o["cls"] == C.DOOR]
    door_px = float(np.median([o["b"] - o["a"] for o in doors])) if doors else None

    # ---- 축척
    if reference:
        (p, q, length) = reference
        d = float(np.hypot(p[0] - q[0], p[1] - q[1]))
        if d < 1:
            raise ValueError("실측 치수의 두 점이 너무 가깝습니다")
        k, source = length / d, "reference"
    elif area_m2:
        k, source = (area_m2 / net_area_px(rooms, t_hi)) ** 0.5, "area"
    elif door_px:
        k, source = door_m / door_px, "manual"
        rep.warnings.append(f"면적을 입력하지 않아 문 폭을 {door_m}m로 가정했습니다")
    else:
        raise ValueError("면적이나 실측 치수 중 하나가 필요합니다")
    rep.m_per_px = k
    if door_px:
        rep.median_door_m = round(door_px * k, 3)
        if not 0.55 <= door_px * k <= 1.2:
            rep.warnings.append(f"문 폭이 {door_px * k:.2f}m로 계산됩니다. 면적(전용/공급)이나 치수를 확인하세요")

    # ---- 현관: 한쪽이 바깥인 문
    outer = [o for o in doors if (o["neg"] is None) != (o["pos"] is None)]
    entrance = None
    if entrance_px and doors:
        entrance = min(doors, key=lambda o: np.hypot(*np.subtract(segs[o["wall"]].point((o["a"] + o["b"]) / 2), entrance_px)))
    elif outer:
        entrance = min(outer, key=lambda o: abs((o["b"] - o["a"]) * k - 0.9))
        if len(outer) > 1:
            rep.warnings.append(f"바깥으로 난 문이 {len(outer)}개입니다. 현관이 맞는지 확인하세요")
    if entrance is None:
        def outside(s: Seg) -> bool:
            m, off = (s.a + s.b) / 2, s.t / 2 + max(3.0, 0.8 * t)
            return (room_at(s.point(m, -off)) is None) != (room_at(s.point(m, off)) is None)
        spots = []  # 다른 개구부와 겹치지 않는 외벽 위의 90cm
        need = 0.9 / k
        for i, s in enumerate(segs):
            if not outside(s):
                continue
            cuts = sorted([(s.a, s.a + t), (s.b - t, s.b), *((o["a"], o["b"]) for o in ops if o["wall"] == i)])
            for (_, a), (b, _) in zip(cuts, cuts[1:]):
                if b - a >= need:
                    spots.append((b - a, i, a))
        if not spots:
            raise VectorizeError("현관을 놓을 외벽을 찾지 못했습니다")
        _, i, a = max(spots)
        s, mid = segs[i], a + need / 2
        off = s.t / 2 + max(3.0, 0.8 * t)
        entrance = dict(cls=C.DOOR, a=int(np.ceil(a)), b=int(np.ceil(a) + np.floor(need)), confidence=0.0, wall=i, neg=room_at(s.point(mid, -off)), pos=room_at(s.point(mid, off)))
        ops.append(entrance)
        rep.warnings.append("현관을 찾지 못해 임시로 넣었습니다. 위치를 옮겨 주세요")

    # ---- m 단위로 출력
    ox, oy = union.bounds[0], union.bounds[1]
    rep.origin_px = (float(ox), float(oy))
    r3 = lambda v: round(float(v), 3)
    pt = lambda x, y: [r3((x - ox) * k), r3((y - oy) * k)]
    walls = [dict(id=f"w{i + 1}", start=pt(*s.point(s.a)), end=pt(*s.point(s.b)), thickness=r3(np.clip(s.t * k, 0.02, 0.6)),
                  confidence=r3(_wall_confidence(mask, s))) for i, s in enumerate(segs)]
    lengths = [abs(w["end"][0] - w["start"][0]) + abs(w["end"][1] - w["start"][1]) for w in walls]

    openings, counts = [], {"door": 0, "win": 0}
    for o in sorted(ops, key=lambda o: (o["wall"], o["a"])):
        s, L = segs[o["wall"]], lengths[o["wall"]]
        off = min(max(0.0, (o["a"] - s.a) * k), L)
        width = min((o["b"] - o["a"]) * k, L - off)
        if width < 0.3:
            continue
        kind = "win" if o["cls"] == C.WINDOW else "door"
        counts[kind] += 1
        # 내림해서 반올림 때문에 벽 끝을 넘지 않게 한다
        item = dict(id=f"{kind}{counts[kind]}", wall_id=walls[o["wall"]]["id"], offset=r3(off), width=int(width * 1000) / 1000)
        if kind == "win":
            item.update(type="window", height=WINDOW_HEIGHT, sill_height=WINDOW_SILL)
        else:
            is_entrance = o is entrance
            sliding = width > 1.3 and not is_entrance
            item.update(type="sliding_door" if sliding else "hinged_door", height=DOOR_HEIGHT, is_entrance=is_entrance)
            if not sliding:
                arc = _swing_from_arc(mask, s, o)
                sign, hinge = arc or _guess_swing(s, o, rooms, segs, is_entrance)
                # 진행 방향 기준 왼쪽: 수평 벽(+x)은 -y, 수직 벽(+y)은 +x
                left = sign < 0 if s.axis == 0 else sign > 0
                item.update(hinge="start" if hinge == "a" else "end", swing_side="left" if left else "right", max_angle=90)
        item["confidence"] = r3(o["confidence"])
        openings.append(item)
    if any(o["type"] == "hinged_door" for o in openings):
        rep.warnings.append("문이 열리는 방향은 추정값입니다. 보정 화면에서 확인하세요")

    out_rooms = []
    for i, (r, label) in enumerate(zip(rooms, _label_rooms(rooms, mask, k))):
        coords = [pt(x, y) for x, y in list(r.exterior.coords)[:-1]]
        out_rooms.append(dict(id=f"room{i + 1}", name=label[0], type=label[1], polygon=coords))

    scene = dict(
        version="1.2", name=name,
        scale=dict(m_per_px=k, source=source, area_m2=round(float(area_m2 or net_area_px(rooms, t_hi) * k * k), 2),
                   reference=dict(start_px=list(map(float, reference[0])), end_px=list(map(float, reference[1])), length_m=float(reference[2])) if reference else None),
        ceiling_height=dict(value=CEILING, source="default"),
        walls=walls, openings=openings, rooms=out_rooms, furniture=[],
        avatar=dict(height=1.62, body_radius=0.225),
        settings=dict(grid_snap=0.05, wall_snap=0.15, analysis_cell=0.025, warn_margin=0.1),
    )
    errors = validate_scene(scene)
    if errors:
        raise VectorizeError("Scene 검사 실패: " + "; ".join(errors[:3]))
    return scene, rep


def _wall_confidence(mask: np.ndarray, s: Seg) -> float:
    x0, y0, x1, y1 = (int(round(v)) for v in s.rect().bounds)
    m = mask[max(0, y0):y1 + 1, max(0, x0):x1 + 1]
    return float(np.isin(m, (C.WALL, C.DOOR, C.WINDOW)).mean()) if m.size else 0.0


def _guess_swing(s: Seg, o: dict, rooms: list[Polygon], segs: list[Seg], is_entrance: bool) -> tuple[int, str]:
    """마스크에 방향 정보가 없을 때의 기본값: 현관은 바깥, 실내 문은 작은 방 안쪽, 경첩은 가까운 직교 벽 쪽."""
    area = lambda i: rooms[i].area if i is not None else float("inf")
    if is_entrance and (o["neg"] is None) != (o["pos"] is None):
        sign = -1 if o["neg"] is None else 1
    else:
        sign = -1 if area(o["neg"]) <= area(o["pos"]) else 1
    cross = [w.c for w in segs if w.axis != s.axis and w.a - w.t <= s.c <= w.b + w.t] + [s.a, s.b]
    da = min((abs(o["a"] - c) for c in cross if c <= o["a"] + 1), default=1e9)
    db = min((abs(c - o["b"]) for c in cross if c >= o["b"] - 1), default=1e9)
    return sign, "a" if da <= db else "b"


def _label_rooms(rooms: list[Polygon], mask: np.ndarray, k: float) -> list[tuple[str, str]]:
    """7클래스 마스크에는 방 종류가 없다. 크기와 설비 비율로 붙인 임시 이름이며 보정 화면에서 고친다."""
    info = []
    for r in rooms:
        m = _fill(r, mask.shape)
        info.append((r.area * k * k, float((mask[m] == C.FIXTURE).mean()) if m.any() else 0.0))
    biggest = max(range(len(rooms)), key=lambda i: info[i][0])
    bath = [i != biggest and a < 6 and f > 0.05 for i, (a, f) in enumerate(info)]
    single = len(rooms) - sum(bath) == 1
    out, nb, nr = [], 0, 0
    for i in range(len(rooms)):
        if bath[i]:
            nb += 1
            out.append((f"화장실 {nb}" if sum(bath) > 1 else "화장실", "bathroom"))
        elif i == biggest:
            out.append(("방", "main") if single else ("거실", "living"))
        else:
            nr += 1
            out.append((f"방 {nr}", "bedroom" if info[i][0] >= 4 else "other"))
    return out


def draw_overlay(image: np.ndarray, scene: dict, rep: Report) -> np.ndarray:
    """원본 위에 벡터 결과를 겹쳐 그린다(BGR)."""
    out = cv2.addWeighted(image, 0.45, np.full_like(image, 255), 0.55, 0)
    px = lambda p: (int(round(p[0] / rep.m_per_px + rep.origin_px[0])), int(round(p[1] / rep.m_per_px + rep.origin_px[1])))
    tint = out.copy()
    for i, r in enumerate(scene["rooms"]):
        color = [(214, 232, 205), (235, 220, 200), (205, 215, 240), (225, 205, 235)][i % 4]
        cv2.fillPoly(tint, [np.array([px(p) for p in r["polygon"]], np.int32)], color)
    out = cv2.addWeighted(tint, 0.6, out, 0.4, 0)
    walls = {w["id"]: w for w in scene["walls"]}
    for w in walls.values():
        cv2.line(out, px(w["start"]), px(w["end"]), (60, 45, 30), max(2, int(w["thickness"] / rep.m_per_px * 0.5)))
    for o in scene["openings"]:
        w = walls[o["wall_id"]]
        a, b = np.array(w["start"]), np.array(w["end"])
        u = (b - a) / np.linalg.norm(b - a)
        color = (225, 130, 40) if o["type"] == "window" else (40, 160, 40) if o.get("is_entrance") else (45, 45, 225)
        cv2.line(out, px(a + u * o["offset"]), px(a + u * (o["offset"] + o["width"])), color, max(3, int(w["thickness"] / rep.m_per_px * 0.8)))
    return out


def read_image(path: str | Path, flags=cv2.IMREAD_COLOR) -> np.ndarray:
    """cv2.imread는 Windows에서 한글 경로를 읽지 못한다."""
    img = cv2.imdecode(np.fromfile(str(path), np.uint8), flags)
    if img is None:
        raise ValueError(f"이미지를 읽을 수 없습니다: {path}")
    return img


def write_image(path: str | Path, img: np.ndarray) -> None:
    ok, buf = cv2.imencode(Path(path).suffix or ".png", img)
    if not ok:
        raise ValueError(f"이미지를 저장할 수 없습니다: {path}")
    buf.tofile(str(path))


def colorize(mask: np.ndarray) -> np.ndarray:
    lut = np.zeros((256, 3), np.uint8)
    lut[: C.NUM_CLASSES] = np.array(C.COLORS)[:, ::-1]
    return lut[mask]


def add_scale_args(ap: argparse.ArgumentParser) -> None:
    ap.add_argument("--area", type=float, help="전용면적(m²)")
    ap.add_argument("--ref", type=float, nargs=5, metavar=("X1", "Y1", "X2", "Y2", "M"), help="실측 치수: 두 점의 픽셀 좌표와 길이(m)")
    ap.add_argument("--entrance", type=float, nargs=2, metavar=("X", "Y"), help="현관 근처의 픽셀 좌표")


def scale_kwargs(a: argparse.Namespace) -> dict:
    return dict(area_m2=a.area, reference=((a.ref[0], a.ref[1]), (a.ref[2], a.ref[3]), a.ref[4]) if a.ref else None,
                entrance_px=tuple(a.entrance) if a.entrance else None)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mask")
    add_scale_args(ap)
    ap.add_argument("--out", default="scene.json")
    ap.add_argument("--overlay", help="확인용 그림 저장 경로")
    ap.add_argument("--image", help="overlay 배경으로 쓸 원본(생략하면 마스크 색상)")
    a = ap.parse_args()
    mask = read_image(a.mask, cv2.IMREAD_UNCHANGED)
    if mask.ndim == 3:
        raise SystemExit("1채널 클래스 마스크가 아닙니다(색칠된 미리보기 이미지일 수 있습니다)")
    try:
        scene, rep = vectorize(mask, name=Path(a.mask).stem, **scale_kwargs(a))
    except ValueError as e:
        raise SystemExit(f"실패: {e}")
    Path(a.out).write_text(json.dumps(scene, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(asdict(rep), ensure_ascii=False, indent=2))
    if a.overlay:
        base = read_image(a.image) if a.image else colorize(mask)
        write_image(a.overlay, draw_overlay(cv2.resize(base, mask.shape[::-1]), scene, rep))
    print(f"저장: {a.out} (벽 {len(scene['walls'])}, 문·창 {len(scene['openings'])}, 방 {len(scene['rooms'])})")


if __name__ == "__main__":
    main()
