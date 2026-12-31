"""AI Hub '건축 도면 데이터'(dataSetSn=71465)를 집 단위로 잘라 평가·학습용으로 바꾼다. zip은 풀지 않는다(풀면 약 750GB).

    python -m training.prepare_aihub --raw "239.건축 도면 데이터"

결과: training/datasets/aihub/{images,masks}/<이름>.png, manifest.json

- 벽·문·창 정답(STR)과 공간 정답(SPA)은 서로 다른 도면에 있다. 그래서 한 그림에는 둘 중 하나만 있다.
  STR 마스크: 1벽 2문 3창, 0은 '벽·문·창이 아님'(방인지 바깥인지 모름), 255는 채점 제외
  SPA 마스크: 방 번호(uint16). 벽 없이 이어진 공간(거실-주방-현관 등)은 한 방으로 합친다. 0은 방이 아님
- 문 정답은 열림 부채꼴까지 포함한다. 양 끝의 벽을 잇는 띠만 문으로 남기고, 찾지 못하면 255로 둔다.
- 원본의 Training/Validation은 거의 같은 도면이 양쪽에 있어 그대로 쓸 수 없다(약 2.5만 곳 중 서로 다른 집은 2,500곳쯤).
  닮은 도면끼리 묶어 묶음 단위로 train 70%, val 15%, test 15%로 나눈다. val·test는 묶음마다 종류별 대표 하나만 쓰고 나머지는 unused.
"""
from __future__ import annotations

import argparse
import json
import re
import zipfile
import zlib
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np

from backend.floorplan import classes as C
from backend.floorplan.vectorize import write_image

STRUCT = {"구조_벽체": C.WALL, "구조_창호": C.WINDOW, "구조_출입문": C.DOOR}
LONG = 1024   # 추론과 같은 긴 변
GAP = 40      # 이 거리(원본 px)의 두 배보다 가까우면 같은 집
TOUCH = 5     # 이보다 가까이 붙은 공간 사이에는 벽이 없다


def opening_band(wall: np.ndarray, box: tuple[int, int, int, int]) -> tuple[int, int, int, int] | None:
    """문·창 상자(x0,y0,x1,y1)에서 벽 속에 있는 부분. 상자의 어느 변이 양쪽 벽을 잇는지 찾는다."""
    x0, y0, x1, y1 = box
    best = None
    for turned in (False, True):
        w = wall.T if turned else wall
        a0, b0, a1, b1 = (y0, x0, y1, x1) if turned else (x0, y0, x1, y1)  # a: 벽 방향, b: 벽 두께 방향
        length, depth = a1 - a0, b1 - b0
        if length < 4 or depth < 2:
            continue
        reach = max(6, round(0.12 * length))
        deep = round(0.6 * length) + 1  # 상자가 벽 바깥에 붙어 있어도 벽 두께 전체가 보이게
        lo, hi = max(0, b0 - deep), min(w.shape[0], b1 + deep)
        left = w[lo:hi, max(0, a0 - reach):max(0, a0 - 1)].any(1)
        right = w[lo:hi, a1 + 1:a1 + 1 + reach].any(1)
        both = np.concatenate([[False], left & right, [False]]).astype(np.int8)
        starts, ends = np.nonzero(np.diff(both) == 1)[0], np.nonzero(np.diff(both) == -1)[0]
        for s, e in zip((starts + lo).tolist(), (ends + lo).tolist()):
            t = e - s
            edge = min(abs(s - b0), abs(e - b1), abs(e - b0), abs(s - b1))
            if t < 3 or t > 0.6 * length or edge > max(reach, 0.35 * t) or e < b0 - 2 or s > b1 + 2:
                continue
            cost = edge + 0.2 * t
            if best is None or cost < best[0]:
                best = (cost, (s, a0, e, a1) if turned else (a0, s, a1, e))
    return best[1] if best else None


def structure_mask(shape, anns) -> tuple[np.ndarray, Counter]:
    mask, stat = np.zeros(shape, np.uint8), Counter()
    for cls, p in anns:
        if cls == C.WALL:
            cv2.fillPoly(mask, [p], C.WALL)
    wall = mask == C.WALL
    for cls, p in anns:
        if cls == C.WALL:
            continue
        x, y, w, h = cv2.boundingRect(p)
        band = opening_band(wall, (x, y, x + w, y + h))
        thin = min(w, h) <= 0.3 * max(w, h)
        if band and not (thin and cls == C.WINDOW):
            stat["띠"] += 1
            if cls == C.DOOR:  # 부채꼴 자리에 벽이 겹쳐 그려진 경우는 벽을 남긴다
                mask[band[1]:band[3], band[0]:band[2]] = cls
            else:
                cv2.fillPoly(mask, [p], C.IGNORE)
                mask[band[1]:band[3], band[0]:band[2]] = cls
        elif thin:
            stat["그대로"] += 1
            cv2.fillPoly(mask, [p], cls)
        else:
            stat["제외"] += 1
            hole = np.zeros(shape, np.uint8)
            cv2.fillPoly(hole, [p], 1)
            mask[(hole > 0) & (mask == 0)] = C.IGNORE
    return mask, stat


def merge_rooms(polys: list[np.ndarray], shape) -> np.ndarray:
    """벽 없이 맞닿은 공간을 합친 방 번호 그림. 모서리만 스친 것은 합치지 않는다."""
    lab, parent = np.zeros(shape, np.uint16), list(range(len(polys) + 1))
    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i
    for i, p in enumerate(polys, 1):
        cv2.fillPoly(lab, [p], i)
    for i, p in enumerate(polys, 1):
        x, y, w, h = cv2.boundingRect(p)
        x0, y0, x1, y1 = max(0, x - TOUCH), max(0, y - TOUCH), x + w + TOUCH, y + h + TOUCH
        sub = lab[y0:y1, x0:x1]
        near = cv2.dilate((sub == i).astype(np.uint8), np.ones((2 * TOUCH + 1,) * 2, np.uint8)) > 0
        ids, n = np.unique(sub[near & (sub != i) & (sub > 0)], return_counts=True)
        for j, k in zip(ids.tolist(), n.tolist()):
            if k / TOUCH > 40:  # 맞닿은 길이(px). 1/100 도면에서 약 35cm
                parent[root(i)] = root(j)
    return np.array([root(i) for i in range(len(parent))], np.uint16)[lab]


@lru_cache(maxsize=None)
def _zip(path: str) -> zipfile.ZipFile:
    return zipfile.ZipFile(path)


def convert(job) -> list[dict]:
    images, labels, name, kind, out = job
    stem = Path(name).stem
    d = json.loads(_zip(labels).read(f"/{stem}.json" if name.startswith("/") else f"{stem}.json").decode("utf-8-sig"))
    if list(Path(out, "images").glob(f"{stem}_*.png")):  # 이미 만든 그림은 정보만 다시 읽는다
        img, shape = None, (d["images"][0]["height"], d["images"][0]["width"])
    else:
        img = cv2.imdecode(np.frombuffer(_zip(images).read(name), np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return []
        shape = img.shape[:2]
    names = {c["id"]: c["name"] for c in d["categories"]}
    anns = [(names[a["category_id"]], np.round(np.array(s, float).reshape(-1, 2)).astype(np.int32)) for a in d["annotations"] for s in a["segmentation"] if len(s) >= 6]
    anns = [(n, p) for n, p in anns if (n in STRUCT if kind == "STR" else n.startswith("공간_"))]
    used = np.zeros(shape, np.uint8)
    for _, p in anns:
        cv2.fillPoly(used, [p], 1)
    k = 8  # 덩어리 찾기는 줄인 그림에서
    small = cv2.dilate(cv2.resize(used, None, fx=1 / k, fy=1 / k, interpolation=cv2.INTER_AREA) | cv2.resize(used, None, fx=1 / k, fy=1 / k, interpolation=cv2.INTER_NEAREST), np.ones((2 * GAP // k + 1,) * 2, np.uint8))
    n, lab, stat, _ = cv2.connectedComponentsWithStats(small)
    if n < 2:
        return []
    if img is None and kind == "STR":
        full, info = np.zeros(shape, np.uint8), Counter()
    else:
        full, info = structure_mask(shape, [(STRUCT[a], p) for a, p in anns]) if kind == "STR" else (merge_rooms([p for _, p in anns], shape), Counter())
    kinds: dict[int, set] = {}  # 방 번호 -> 합쳐진 공간 이름
    if kind == "SPA":
        for a, p in anns:
            hole = np.zeros(shape, np.uint8)
            cv2.fillPoly(hole, [p], 1)
            ids, count = np.unique(full[hole > 0], return_counts=True)
            kinds.setdefault(int(ids[count.argmax()]), set()).add(a.removeprefix("공간_"))
    out, rows, biggest = Path(out), [], stat[1:, cv2.CC_STAT_AREA].max()
    for i in range(1, n):
        if stat[i, cv2.CC_STAT_AREA] < 0.2 * biggest:
            continue
        x, y, w, h = (int(v) * k for v in stat[i, :4])
        m = round(0.03 * max(w, h))
        x0, y0, x1, y1 = max(0, x - m), max(0, y - m), min(shape[1], x + w + m), min(shape[0], y + h + m)
        inside = Counter(a for a, p in anns if lab[min(lab.shape[0] - 1, max(0, int(p[:, 1].mean()) // k)), min(lab.shape[1] - 1, max(0, int(p[:, 0].mean()) // k))] == i)
        s = LONG / max(x1 - x0, y1 - y0)
        size = (max(1, round((x1 - x0) * s)), max(1, round((y1 - y0) * s)))
        key = f"{stem}_{i}"
        if img is not None:
            write_image(out / "images" / f"{key}.png", cv2.resize(img[y0:y1, x0:x1], size, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC))
            write_image(out / "masks" / f"{key}.png", cv2.resize(full[y0:y1, x0:x1], size, interpolation=cv2.INTER_NEAREST))
        rows.append(dict(key=key, sheet=stem, kind=kind, type=stem[:3], counts=dict(inside), rooms={str(v): sorted(kinds.get(v, ())) for v in np.unique(full[y0:y1, x0:x1]).tolist() if v} if kind == "SPA" else {}, openings=dict(info) if i == 1 else {}))
    return rows


def fingerprint(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """같은 도면을 조금 다르게 자른 것도 찾기 위한 256비트 지문(이웃한 칸의 밝기 비교). (원래, 좌우 반전)"""
    g = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_GRAYSCALE)
    g = cv2.GaussianBlur(cv2.resize(g, (128, 128), interpolation=cv2.INTER_AREA), (0, 0), 3)
    s = cv2.resize(g, (17, 16), interpolation=cv2.INTER_AREA).astype(int)
    return np.packbits(s[:, 1:] > s[:, :-1]), np.packbits(s[:, ::-1][:, 1:] > s[:, ::-1][:, :-1])


def group(prints: np.ndarray, flipped: np.ndarray, bits: int) -> np.ndarray:
    """지문이 bits 이하로 다르거나 좌우로 뒤집으면 그런 도면을 이어 묶는다. 묶음 번호를 돌려준다."""
    both, inverse = np.unique(np.concatenate([prints, flipped]), axis=0, return_inverse=True)
    inverse = inverse.ravel()
    ones = np.array([bin(i).count("1") for i in range(256)], np.uint8)
    parent = list(range(len(both)))
    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    n = len(prints)
    for i, x in enumerate(both):
        for k in np.nonzero(ones[both[i + 1:] ^ x].sum(1) <= bits)[0].tolist():
            parent[root(i + 1 + k)] = root(i)
    for a, b in zip(inverse[:n].tolist(), inverse[n:].tolist()):
        parent[root(a)] = root(b)
    return np.unique([root(i) for i in inverse[:n].tolist()], return_inverse=True)[1].ravel()


def assign(rows: list[dict], groups: np.ndarray) -> None:
    """묶음 단위로 나눈다. 묶음의 이름은 가장 앞선 도면 이름이라 자료 순서와 무관하다."""
    members: dict[int, list[dict]] = {}
    for r, g in zip(rows, groups.tolist()):
        members.setdefault(g, []).append(r)
    for rs in members.values():
        name = min(r["key"] for r in rs)
        k = zlib.crc32(name.encode()) % 100
        split = "train" if k < 70 else "val" if k < 85 else "test"
        size, chosen = Counter(r["kind"] for r in rs), set()
        for r in sorted(rs, key=lambda r: zlib.crc32(r["key"].encode())):
            r["group"] = name
            r["split"] = split if split == "train" or r["kind"] not in chosen else "unused"
            r["weight"] = round(size[r["kind"]] ** -0.5, 5)  # 많이 반복된 도면이 학습을 차지하지 않게
            chosen.add(r["kind"])


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--raw", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=Path("training/datasets/aihub"))
    ap.add_argument("--apartments", type=int, default=3500, help="원본 Training에서 종류마다 쓸 아파트 도면 수. 나머지는 모두 쓴다")
    ap.add_argument("--same-bits", type=int, default=58, help="지문이 이만큼 이하로 다르면 같은 집으로 본다(256비트 중)")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--limit", type=int, help="zip 종류마다 이만큼만(시험용)")
    a = ap.parse_args()
    for d in ("images", "masks"):
        (a.out / d).mkdir(parents=True, exist_ok=True)
    jobs = []
    for side, kind in ((s, k) for s in "VT" for k in ("STR", "SPA")):
        images, labels = sorted(a.raw.rglob(f"{side}S_{kind}*.zip")), next(a.raw.rglob(f"{side}L_{kind}.zip"), None)
        if not images or not labels:
            raise SystemExit(f"{side}S_{kind}, {side}L_{kind} zip을 찾지 못했습니다: {a.raw}")
        plans = sorted((zlib.crc32(re.findall(r"\d+", n)[-1].encode()), n, str(z)) for z in images for n in _zip(str(z)).namelist() if "_FP_" in n and n.lower().endswith(".png"))
        if side == "T":
            flats = [p for p in plans if "APT_" in p[1]]
            plans = flats[:a.apartments] + [p for p in plans if "APT_" not in p[1]]
        jobs += [(z, str(labels), n, kind, str(a.out)) for _, n, z in plans[:a.limit]]
    with ProcessPoolExecutor(a.workers) as ex:
        rows = [r for rs in ex.map(convert, jobs, chunksize=4) for r in rs]
        rows = list({r["key"]: r for r in rows}.values())
        prints = list(ex.map(fingerprint, [a.out / "images" / f"{r['key']}.png" for r in rows], chunksize=64))
    assign(rows, group(np.stack([p for p, _ in prints]), np.stack([p for _, p in prints]), a.same_bits))
    (a.out / "manifest.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"도면 {len(jobs)}장 → 집 {len(rows)}곳, 서로 다른 집 {len({r['group'] for r in rows})}곳", dict(sorted(Counter((r["split"], r["kind"]) for r in rows).items())))


if __name__ == "__main__":
    main()
