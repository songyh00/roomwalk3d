"""CubiCasa5K(SVG 원본)를 7클래스 마스크로 래스터화해 학습용 형식으로 바꾼다.

    python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k

원본: <분류>/<번호>/{F1_original.png, F1_scaled.png, model.svg}와 train.txt, val.txt, test.txt
결과: training/datasets/cubicasa5k/{images,masks}/<분류>_<번호>.png, manifest.json, preview/*.png, report.json

- model.svg의 좌표는 F1_scaled.png의 픽셀과 1:1이다. svg의 width/height는 그림 크기와 다르므로 비율을 맞추면 안 된다.
- 여러 층이 있으면 한 그림에 모두 그려져 있고, 2층부터는 display:none이다. 숨은 층도 함께 칠한다.
- --outdoor는 야외(발코니·테라스 등) 자리만 outdoor/ 폴더에 따로 저장한다. 발코니를 방으로 보는 한국 도면과 섞어 학습할 때 이 자리를 뺀다.
- 문은 열림 호를 빼고 벽 속의 문 자리만 칠한다. 야외(Space Outdoor)는 배경이다. 기둥은 벽으로 본다.
반드시 preview 그림을 눈으로 확인할 것.
"""
from __future__ import annotations

import argparse
import json
import re
import xml.etree.ElementTree as ET
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from backend.floorplan import classes as C
from backend.floorplan.vectorize import colorize, read_image, write_image

KEY = re.compile(r"(high_quality_architectural|high_quality|colorful)[/\\_\-. ]+(\d+)")
NUM = r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
TOKEN = re.compile(rf"[A-Za-z]|{NUM}")
SHAPES = {"polygon", "polyline", "rect", "circle", "ellipse", "path"}
PAINT_ORDER = (C.ROOM, C.STAIRS, C.FIXTURE, C.WALL, C.WINDOW, C.DOOR)  # 뒤에 칠한 것이 위에 온다
MIN_ALIGNMENT = 0.385  # 전체 도면을 재서 정했다: 0.372 이하 6장은 모두 어긋난 라벨, 0.398부터는 정상
SHIFT = 4  # fillPoly 소수점 비트


def key_of(text: str) -> str | None:
    m = KEY.search(text.replace("\\", "/"))
    return f"{m[1]}_{m[2]}" if m else None


def index(raw: Path) -> dict[str, Path]:
    """도면 이름 -> 폴더"""
    out: dict[str, Path] = {}
    for svg in sorted(raw.rglob("model.svg")):
        k = key_of(svg.parent.relative_to(raw).as_posix())
        if k is None:
            continue
        if k in out:
            raise SystemExit(f"같은 도면이 두 번 있습니다: {out[k]}, {svg.parent}")
        out[k] = svg.parent
    return out


def splits(raw: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for name in ("train", "val", "test"):
        files = sorted(raw.rglob(f"{name}.txt"), key=lambda p: ("split" not in str(p).lower(), len(p.parts)))
        if not files:
            raise SystemExit(f"{name}.txt를 찾지 못했습니다: {raw}")
        for line in files[0].read_text(encoding="utf-8").splitlines():
            k = key_of(line.strip())
            if not k:
                continue
            if out.get(k, name) != name:
                raise SystemExit(f"{k}가 {out[k]}과 {name}에 모두 있습니다(데이터 누수)")
            out[k] = name
    return out


def matrix(text: str | None) -> np.ndarray:
    """SVG transform -> 3x3. 데이터에는 matrix와 translate만 나온다."""
    out = np.eye(3)
    for name, args in re.findall(r"(\w+)\s*\(([^)]*)\)", text or ""):
        v = [float(x) for x in re.findall(NUM, args)]
        if name == "matrix" and len(v) == 6:
            m = np.array([[v[0], v[2], v[4]], [v[1], v[3], v[5]], [0, 0, 1]])
        elif name == "translate" and v:
            m = np.array([[1, 0, v[0]], [0, 1, v[1] if len(v) > 1 else 0], [0, 0, 1]])
        else:
            raise ValueError(f"지원하지 않는 transform: {name}")
        out = out @ m
    return out


def ellipse_points(cx: float, cy: float, rx: float, ry: float) -> np.ndarray:
    a = np.linspace(0, 2 * np.pi, 48, endpoint=False)
    return np.stack([cx + rx * np.cos(a), cy + ry * np.sin(a)], 1)


def arc_points(p0: complex, rx: float, ry: float, rot: float, large: bool, sweep: bool, p1: complex) -> list[complex]:
    """SVG 타원호를 꺾은선으로(명세 F.6.5)"""
    rx, ry = abs(rx), abs(ry)
    if p0 == p1 or not rx or not ry:
        return [p1]
    turn = np.exp(1j * np.radians(rot))
    d = (p0 - p1) / 2 / turn
    k = (d.real / rx) ** 2 + (d.imag / ry) ** 2
    if k > 1:
        rx, ry, k = rx * k ** 0.5, ry * k ** 0.5, 1.0
    c = (1 / k - 1) ** 0.5 * (-1 if large == sweep else 1) * complex(rx * d.imag / ry, -ry * d.real / rx)
    ang = lambda z: np.arctan2(z.imag / ry, z.real / rx)
    a0, a1 = ang(d - c), ang(-d - c)
    if sweep and a1 < a0:
        a1 += 2 * np.pi
    elif not sweep and a1 > a0:
        a1 -= 2 * np.pi
    t = np.linspace(a0, a1, 17)[1:]
    return list((rx * np.cos(t) + 1j * ry * np.sin(t) + c) * turn + (p0 + p1) / 2)


def path_points(d: str) -> list[np.ndarray]:
    """path의 d를 하위 경로별 꺾은선으로 편다. 점은 복소수 x+yj로 다룬다."""
    tok = TOKEN.findall(d)
    subs: list[list[complex]] = []
    i, cmd, cur, start, ctrl, prev = 0, "", 0j, 0j, 0j, ""

    def num() -> float:
        nonlocal i
        i += 1
        return float(tok[i - 1])

    def flag() -> bool:
        """호의 플래그는 '01-5'처럼 다음 수와 붙어 있을 수 있다"""
        nonlocal i
        s = tok[i]
        if len(s) > 1:
            tok[i] = s[1:]
        else:
            i += 1
        return s[0] == "1"

    while i < len(tok):
        if tok[i].isalpha():
            cmd = tok[i]
            i += 1
        elif cmd in "Zz":
            raise ValueError("잘못된 path")
        op, rel = cmd.upper(), cmd.islower()
        base = cur if rel else 0j
        pt = lambda: base + complex(num(), num())
        if op == "Z":
            cur = start
        elif op == "M":
            cur = start = pt()
            subs.append([cur])
            cmd = "l" if rel else "L"  # 뒤따르는 좌표쌍은 선이다
        elif op not in "LHVCSQTA" or not subs:
            raise ValueError(f"지원하지 않는 path 명령: {cmd}")
        else:
            if prev == "Z":
                subs.append([cur])
            p0 = cur
            t = np.linspace(0, 1, 13)[1:]
            if op == "L":
                new = [pt()]
            elif op == "H":
                new = [complex(num() + base.real, cur.imag)]
            elif op == "V":
                new = [complex(cur.real, num() + base.imag)]
            elif op in "CS":
                c1 = pt() if op == "C" else (2 * cur - ctrl if prev in ("C", "S") else cur)
                ctrl, p3 = pt(), pt()
                new = list((1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * c1 + 3 * (1 - t) * t ** 2 * ctrl + t ** 3 * p3)
            elif op in "QT":
                ctrl = pt() if op == "Q" else (2 * cur - ctrl if prev in ("Q", "T") else cur)
                p2 = pt()
                new = list((1 - t) ** 2 * p0 + 2 * (1 - t) * t * ctrl + t ** 2 * p2)
            else:
                rx, ry, rot = num(), num(), num()
                large, sweep = flag(), flag()
                new = arc_points(p0, rx, ry, rot, large, sweep, pt())
            subs[-1] += new
            cur = new[-1]
        prev = op
    return [np.array([(z.real, z.imag) for z in s]) for s in subs]


def tag_of(e: ET.Element) -> str:
    return e.tag.rsplit("}", 1)[-1]


def shape_points(e: ET.Element, m: np.ndarray) -> list[np.ndarray]:
    """도형 하나의 외곽선(그림 픽셀 좌표). 좌표가 깨진(NaN 등) 도형은 버린다."""
    tag = tag_of(e)
    f = lambda name: float(re.match(NUM, e.get(name, "0").strip())[0])
    try:
        if "nan" in (e.get("points", "") + e.get("d", "")).lower():
            return []
        if tag in ("polygon", "polyline"):
            v = [float(x) for x in re.findall(NUM, e.get("points", ""))]
            polys = [np.array(v[: len(v) // 2 * 2]).reshape(-1, 2)]
        elif tag == "rect":
            x, y, w, h = f("x"), f("y"), f("width"), f("height")
            polys = [np.array([(x, y), (x + w, y), (x + w, y + h), (x, y + h)])]
        elif tag == "circle":
            polys = [ellipse_points(f("cx"), f("cy"), f("r"), f("r"))]
        elif tag == "ellipse":
            polys = [ellipse_points(f("cx"), f("cy"), f("rx"), f("ry"))]
        else:
            polys = path_points(e.get("d", ""))
        m = m @ matrix(e.get("transform"))
    except (ValueError, IndexError, TypeError):
        return []
    polys = [p @ m[:2, :2].T + m[:2, 2] for p in polys if len(p) >= 3]
    return [p for p in polys if np.isfinite(p).all() and np.abs(p).max() < 1e5]


def parse_svg(path: Path, outdoor: bool = False) -> dict[int, list[np.ndarray]]:
    """클래스 번호 -> 외곽선 목록. outdoor면 야외 공간을 C.ROOM 자리에 대신 담는다."""
    out: dict[int, list[np.ndarray]] = {c: [] for c in PAINT_ORDER}

    def own(e: ET.Element, m: np.ndarray, cls: int) -> None:
        """바로 아래 도형만. 문의 호, 계단 화살표 등 안쪽 장식은 뺀다."""
        for ch in e:
            if tag_of(ch) in SHAPES:
                out[cls].extend(shape_points(ch, m))

    def deep(e: ET.Element, m: np.ndarray, cls: int) -> None:
        for ch in e:
            if tag_of(ch) in SHAPES:
                out[cls].extend(shape_points(ch, m))
            elif tag_of(ch) == "g" and not re.search(r"display:\s*none", ch.get("style", "")) and ch.get("class") not in ("Name", "Direction", "electricitySign"):
                deep(ch, m @ matrix(ch.get("transform")), cls)

    def walk(e: ET.Element, m: np.ndarray) -> None:
        m = m @ matrix(e.get("transform"))
        names = e.get("class", "").split()
        kind = names[0] if names else ""
        if kind == "FixedFurniture":
            edge = [ch for ch in e if ch.get("class") in ("BoundaryPolygon", "BoundaryPath")]
            for ch in edge or [e]:  # 세면대 등은 외곽선이 없어 안쪽 도형을 쓴다
                deep(ch, m if ch is e else m @ matrix(ch.get("transform")), C.FIXTURE)
            return
        if kind == "Space":
            if ("Outdoor" in names) == outdoor:
                own(e, m, C.ROOM)
            return
        if kind == "Stairs":
            for ch in e:  # Flight, Winding, Landing ...
                own(ch, m @ matrix(ch.get("transform")), C.STAIRS)
            return
        if kind in ("FloorsCompose", "SelectionControls"):
            return
        cls = {"Wall": C.WALL, "Column": C.WALL, "Railing": C.STAIRS, "Door": C.DOOR, "Window": C.WINDOW}.get(kind)
        if cls is not None:
            own(e, m, cls)
        if kind in ("Door", "Window"):
            return
        for ch in e:  # 문과 창은 벽 안에 들어 있다
            if tag_of(ch) in ("g", "svg"):
                walk(ch, m)

    walk(ET.parse(path).getroot(), np.eye(3))
    return out


def rasterize(polys: dict[int, list[np.ndarray]], h: int, w: int) -> np.ndarray:
    mask = np.zeros((h, w), np.uint8)
    for cls in PAINT_ORDER:
        for p in polys[cls]:  # 픽셀 중심이 정수 좌표가 되도록 0.5를 뺀다
            cv2.fillPoly(mask, [np.round((p - 0.5) * (1 << SHIFT)).astype(np.int32)], cls, cv2.LINE_8, SHIFT)
    return mask


def alignment(image: np.ndarray, mask: np.ndarray) -> float:
    """벽·문·창 경계 중 그림의 선 위에 놓인 비율. 라벨이 맞으면 대개 0.5를 넘고, 어긋나면 크게 떨어진다."""
    edges = cv2.dilate(cv2.Canny(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), 60, 150), np.ones((3, 3), np.uint8)) > 0
    solid = np.isin(mask, (C.WALL, C.DOOR, C.WINDOW)).astype(np.uint8)
    border = cv2.morphologyEx(solid, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)) > 0
    return float(edges[border].mean()) if border.any() else 0.0


def convert(job: tuple) -> dict:
    key, folder, out, long_side = job
    scaled = folder / "F1_scaled.png"
    if not scaled.exists():
        return dict(key=key, error="F1_scaled.png 없음")
    others = [p for p in folder.glob("F[2-9]_scaled.png")]
    if others:  # 거의 모두 같은 그림이다. 다르면 층마다 배율이 달라 한 그림에 겹칠 수 없다
        data = scaled.read_bytes()
        if any(p.stat().st_size != len(data) or p.read_bytes() != data for p in others):
            return dict(key=key, error="층마다 그림이 다름")
    try:
        image = read_image(scaled)
        polys = parse_svg(folder / "model.svg")
    except (ET.ParseError, ValueError, OSError) as e:
        return dict(key=key, error=f"읽기 실패({type(e).__name__})")
    if not polys[C.WALL]:
        return dict(key=key, error="벽 없음")
    h, w = image.shape[:2]
    mask = rasterize(polys, h, w)
    k = min(1.0, long_side / max(h, w))
    if k < 1:
        size = (max(1, round(w * k)), max(1, round(h * k)))
        image, mask = cv2.resize(image, size, interpolation=cv2.INTER_AREA), cv2.resize(mask, size, interpolation=cv2.INTER_NEAREST)
    fit = alignment(image, mask)
    if fit < MIN_ALIGNMENT:
        return dict(key=key, error="라벨과 그림이 어긋남", fit=round(fit, 3))
    write_image(Path(out, "images", f"{key}.png"), image)
    write_image(Path(out, "masks", f"{key}.png"), mask)
    return dict(key=key, fit=round(fit, 3), counts=np.bincount(mask.ravel(), minlength=C.NUM_CLASSES).tolist())


def save_outdoor(job: tuple) -> int:
    key, folder, out = job
    h, w = read_image(folder / "F1_scaled.png").shape[:2]
    mask = np.zeros((h, w), np.uint8)
    for p in parse_svg(folder / "model.svg", outdoor=True)[C.ROOM]:
        cv2.fillPoly(mask, [np.round((p - 0.5) * (1 << SHIFT)).astype(np.int32)], 1, cv2.LINE_8, SHIFT)
    size = read_image(Path(out, "masks", f"{key}.png"), cv2.IMREAD_UNCHANGED).shape[::-1]
    if mask.any():
        write_image(Path(out, "outdoor", f"{key}.png"), cv2.resize(mask, size, interpolation=cv2.INTER_NEAREST))
    return int(mask.any())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--raw", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=Path("training/datasets/cubicasa5k"))
    ap.add_argument("--long-side", type=int, default=1024)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--limit", type=int, help="앞의 N장만(점검용)")
    ap.add_argument("--outdoor", action="store_true", help="이미 변환한 데이터에 야외 자리만 더한다")
    a = ap.parse_args()
    if not a.raw.is_dir():
        raise SystemExit(f"폴더가 없습니다: {a.raw}")
    folders = index(a.raw)
    if a.outdoor:
        (a.out / "outdoor").mkdir(exist_ok=True)
        manifest = json.loads((a.out / "manifest.json").read_text(encoding="utf-8"))
        jobs = [(k, folders[k], str(a.out)) for name in ("train", "val", "test") for k in manifest[name]]
        with ProcessPoolExecutor(a.workers) as ex:
            print(f"야외가 있는 도면 {sum(ex.map(save_outdoor, jobs, chunksize=16))} / {len(jobs)}")
        return
    split = splits(a.raw)
    keys = sorted(k for k in split if k in folders)
    print(f"분할 목록 {len(split)}, 도면 폴더 {len(folders)} → 짝 {len(keys)}")
    if not keys:
        raise SystemExit(f"model.svg가 있는 도면을 찾지 못했습니다. <분류>/<번호>/model.svg 구조인지 확인하세요: {a.raw}")
    if len(keys) < len(split):
        print(f"경고: 목록에는 있지만 폴더가 없는 도면 {len(split) - len(keys)}개. 예: {sorted(set(split) - set(folders))[:5]}")
    if a.limit:
        keep = []
        for name in ("train", "val", "test"):  # 세 분할이 모두 남도록
            group = [k for k in keys if split[k] == name]
            keep += group[: max(1, a.limit * len(group) // len(keys))]
        keys = keep
    for d in ("images", "masks", "preview"):
        (a.out / d).mkdir(parents=True, exist_ok=True)
    jobs = [(k, folders[k], a.out, a.long_side) for k in keys]
    with ProcessPoolExecutor(a.workers, initializer=cv2.setNumThreads, initargs=(1,)) as ex:
        results = []
        for i, r in enumerate(ex.map(convert, jobs, chunksize=8), 1):
            results.append(r)
            if i % 500 == 0:
                print(f"  {i}/{len(jobs)}")
    good = [r for r in results if "error" not in r]
    errors = Counter(r["error"] for r in results if "error" in r)
    if not good:
        raise SystemExit(f"변환된 도면이 없습니다: {dict(errors)}")
    manifest = {n: [r["key"] for r in good if split[r["key"]] == n] for n in ("train", "val", "test")}
    (a.out / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")

    total = np.sum([r["counts"] for r in good], axis=0)
    ratio = {n: round(float(v), 4) for n, v in zip(C.NAMES, total / total.sum())}
    warn = []
    if not (ratio["wall"] > ratio["door"] and ratio["wall"] > ratio["window"] and ratio["door"] < 0.08 and ratio["window"] < 0.08 and ratio["room"] > ratio["wall"]):
        warn.append("클래스 비율이 예상과 다릅니다. preview로 확인하세요")
    report = dict(counts={k: len(v) for k, v in manifest.items()}, class_ratio=ratio, door_mask="문 자리만", dropped=dict(errors),
                  dropped_keys={r["key"]: r["error"] for r in results if "error" in r}, warnings=warn)
    (a.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for r in good[:: max(1, len(good) // 12)][:12]:
        img, m = (read_image(a.out / d / f"{r['key']}.png", f) for d, f in (("images", cv2.IMREAD_COLOR), ("masks", cv2.IMREAD_UNCHANGED)))
        write_image(a.out / "preview" / f"{r['key']}.png", np.hstack([img, cv2.addWeighted(img, 0.35, colorize(m), 0.65, 0)]))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    print(f"\n완료: {a.out}\n색: 벽=검정, 문=빨강, 창=파랑, 방=연두, 계단·난간=노랑, 설비=보라\n{a.out / 'preview'}의 그림을 꼭 확인하세요")


if __name__ == "__main__":
    main()
