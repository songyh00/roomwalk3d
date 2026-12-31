"""한국 도면(AI Hub) 평가. 먼저 training.prepare_aihub를 실행한다.

    python -m training.evaluate_aihub --ckpt training/runs/exp_a/best.pt --split val

벽·문·창(STR)과 방(SPA)은 서로 다른 도면으로 잰다. 정답이 없는 부분은 채점하지 않는다.
- STR: 벽·문·창 IoU, 문·창 개수 F1. 모델의 방·바깥 구분은 정답이 없어 보지 않는다.
- SPA: 방 영역 IoU, 벡터화까지 마친 방 F1(IoU 0.5), 정답 방의 85% 이상을 덮은 도면 비율. 바닥의 1%보다 작은 방(배관 공간 등)은 뺀다.
SPA-실내는 발코니·실외기실과 공용부(계단실·엘리베이터·홀)를 채점에서 뺀 값이다. CubiCasa5K는 발코니를 바깥으로 가르친다.
SPA는 현관이 1개인 도면만 '한 집'으로 보고 따로 집계한다.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
import torch

from backend.floorplan import classes as C
from backend.floorplan.infer import predict_mask
from backend.floorplan.vectorize import colorize, draw_overlay, read_image, vectorize, write_image

from .evaluate import room_masks
from .metrics import confusion, f1, iou, match_instances, match_rooms
from .model import load_checkpoint

OPEN = (C.WALL, C.DOOR, C.WINDOW)
OUTER = {"발코니", "실외기실", "계단실", "엘리베이터", "엘리베이터홀"}


def score_structure(pred: np.ndarray, true: np.ndarray) -> dict:
    p = np.where(np.isin(pred, OPEN), pred, 0).astype(np.uint8)
    skip = true == C.IGNORE
    cm = confusion(p, true)
    p, t = np.where(skip, 0, p), np.where(skip, 0, true)
    return dict(cm=cm, inst={c: match_instances(p, t, c) for c in (C.DOOR, C.WINDOW)})


def score_rooms(pred: np.ndarray, true: np.ndarray, result: tuple | str | None = None, skip: frozenset[int] = frozenset()) -> tuple[dict, tuple | str]:
    """result는 이미 벡터화한 결과(다시 채점할 때), skip은 채점에서 뺄 방 번호"""
    ids, area = np.unique(true[true > 0], return_counts=True)
    big = (area >= 0.01 * area.sum()) & ~np.isin(ids, list(skip))
    tiny = np.isin(true, ids[~big])
    want = [true == i for i in ids[big]]
    floor = np.isin(true, ids[big])
    room = np.isin(pred, (C.ROOM, C.STAIRS, C.FIXTURE)) & ~tiny
    row = dict(inter=int((room & floor).sum()), union=int((room | floor).sum()), rooms=(0, 0, len(want)), usable=False, seen=False, why=None)
    if result is None:
        try:
            result = vectorize(pred)
        except ValueError as e:
            result = str(e)[:40]
    if isinstance(result, str):
        return {**row, "why": result, "cover": {int(i): 0.0 for i in ids[big]}}, result
    scene, rep = result
    found = [r for r in room_masks(scene, rep, true.shape) if (r & tiny).sum() < 0.5 * r.sum()]
    cover = np.any(found, axis=0) if found else np.zeros(true.shape, bool)
    row.update(rooms=match_rooms(found, want), usable=bool(rep.room_coverage >= 0.85 and rep.wall_coverage >= 0.85),
               cover={int(i): float((w & cover).sum() / w.sum()) for i, w in zip(ids[big], want)}, seen=bool((floor & cover).sum() >= 0.85 * floor.sum()))
    return row, result


def summarize(rows: list[dict], kind: str, n_boot: int = 1000) -> dict:
    """같은 도면지에서 잘라 낸 집들은 닮았으므로 도면지 단위로 다시 뽑아 신뢰구간을 낸다."""
    sheets = {}
    for i, r in enumerate(rows):
        sheets.setdefault(r["sheet"], []).append(i)
    groups = [np.array(v) for v in sheets.values()]
    if kind == "STR":
        cm = np.stack([r["cm"] for r in rows])
        inst = {c: np.array([r["inst"][c] for r in rows]) for c in (C.DOOR, C.WINDOW)}
        def stats(i):
            v = iou(cm[i].sum(0))
            return {"벽 IoU": v[C.WALL], "문 IoU": v[C.DOOR], "창 IoU": v[C.WINDOW], "문 F1": f1(*inst[C.DOOR][i].sum(0).tolist()), "창 F1": f1(*inst[C.WINDOW][i].sum(0).tolist())}
    else:
        area = np.array([(r["inter"], r["union"]) for r in rows])
        rooms = np.array([r["rooms"] for r in rows])
        flag = np.array([(r["usable"], r["seen"]) for r in rows], float)
        def stats(i):
            a, (tp, fp, fn), g = area[i].sum(0), rooms[i].sum(0).tolist(), flag[i].mean(0)
            return {"방 IoU": a[0] / a[1], "방 F1": f1(tp, fp, fn), "방 정밀도": tp / max(1, tp + fp), "방 재현율": tp / max(1, tp + fn), "벡터화 성공률": g[0], "방 인식 도면(정답 85%↑)": g[1]}
    rng = np.random.default_rng(0)
    point = stats(np.arange(len(rows)))
    boots = [stats(np.concatenate([groups[k] for k in rng.integers(0, len(groups), len(groups))])) for _ in range(n_boot)]
    return dict(n=len(rows), sheets=len(groups), metrics={k: [round(float(v), 4), *(round(float(q), 4) for q in np.nanpercentile([b[k] for b in boots], [2.5, 97.5]))] for k, v in point.items()})


def groups_of(rows: list[dict], kind: str) -> dict[str, list[dict]]:
    out = {"전체": rows}
    if kind == "SPA":
        one = [r for r in rows if r["counts"].get("공간_현관") == 1]
        small = lambda r: r["counts"].get("공간_침실", 0) <= 2
        out |= {"한 집": one, "한 집, 침실 0~2개": [r for r in one if small(r)], "한 집, 침실 3개 이상": [r for r in one if not small(r)]}
    return out | {f"{n}": [r for r in rows if r["type"] == t] for t, n in (("APT", "아파트"), ("ROW", "연립·다세대"), ("DEH", "단독"))}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--data", type=Path, default=Path("training/datasets/aihub"))
    ap.add_argument("--split", default="val", choices=("val", "test"))
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    out = a.out or Path(a.ckpt).parent / f"eval_aihub_{a.split}"
    out.mkdir(parents=True, exist_ok=True)
    model = load_checkpoint(a.ckpt, "cuda" if torch.cuda.is_available() else "cpu")[0]
    rows = [r for r in json.loads((a.data / "manifest.json").read_text(encoding="utf-8")) if r["split"] == a.split]
    for r in rows:
        r["rooms_by_id"] = r.pop("rooms")
    for i, r in enumerate(rows):
        img, true = read_image(a.data / "images" / f"{r['key']}.png"), read_image(a.data / "masks" / f"{r['key']}.png", cv2.IMREAD_UNCHANGED)
        pred, result = predict_mask(model, img), None
        if r["kind"] == "STR":
            r.update(score_structure(pred, true))
        else:
            s, result = score_rooms(pred, true)
            r.update(s)
            outer = frozenset(int(k) for k, v in r["rooms_by_id"].items() if v and set(v) <= OUTER)
            r["indoor"] = score_rooms(pred, true, result, outer)[0]
            result = None if isinstance(result, str) else result
        if i % 12 == 0:  # 고르게 뽑은 표본. 잘된 것만 보지 않게
            view = [img, colorize(pred)] + ([draw_overlay(img, *result)] if result else [])
            write_image(out / f"{r['key']}.png", np.hstack(view))
        if (i + 1) % 200 == 0:
            print(f"  {i + 1}/{len(rows)}", flush=True)
    result = {}
    for kind in ("STR", "SPA", "SPA-실내"):
        part = [r for r in rows if r["kind"] == kind[:3]]
        if kind == "SPA-실내":
            part = [{**r, **r["indoor"]} for r in part if r["indoor"]["cover"]]
        g = {k: summarize(v, kind) for k, v in groups_of(part, kind[:3]).items() if v}
        result[kind] = g
        print(f"\n[{kind}] " + ", ".join(f"{k} {v['n']}곳/{v['sheets']}장" for k, v in g.items()))
        print("| 지표 | " + " | ".join(g) + " |\n|" + "---|" * (len(g) + 1))
        for m in next(iter(g.values()))["metrics"]:
            print(f"| {m} | " + " | ".join("{:.3f} ({:.3f}~{:.3f})".format(*v["metrics"][m]) for v in g.values()) + " |")
    cover: dict[str, list[float]] = {}
    for r in rows:
        for k, v in r.get("cover", {}).items():
            for name in r["rooms_by_id"].get(str(k), ()):
                cover.setdefault(name, []).append(v)
    result["공간별"] = {k: dict(n=len(v), found=round(float(np.mean(np.array(v) >= 0.5)), 3)) for k, v in sorted(cover.items(), key=lambda x: -len(x[1]))}
    print("\n공간별로 절반 이상 덮은 비율:", ", ".join(f"{k} {v['found']:.0%}({v['n']})" for k, v in result["공간별"].items()))
    plans = [{k: v for k, v in r.items() if k not in ("cm", "inst", "openings")} for r in rows]
    (out / "metrics.json").write_text(json.dumps(dict(source=a.ckpt, split=a.split, groups=result, plans=plans), ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
