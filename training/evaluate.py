"""테스트셋 평가. 도면 단위 부트스트랩 95% 신뢰구간을 함께 낸다.

    python -m training.evaluate --ckpt training/runs/exp_a/best.pt
    python -m training.evaluate --gt                     # 정답 마스크를 벡터화만 해 본다(모델 불필요)

같은 --data, --split으로 A/B/C를 돌리면 Before/After 표가 된다.
전체, 단일 층, 다층(한 장에 도면이 여러 개)을 나눠 집계한다. 다층은 정답 마스크의 덩어리 수로 판단한다.
벡터화 성공률은 벡터화가 스스로 매긴 점수(예측 마스크 기준)이고, 방 F1과 방 인식 도면은 정답 마스크와 비교한 값이다.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

import cv2
import numpy as np
import torch

from backend.floorplan import classes as C
from backend.floorplan.infer import predict_mask
from backend.floorplan.vectorize import colorize, draw_overlay, vectorize, write_image

from .data import FloorplanDataset
from .metrics import confusion, drawings, f1, iou, match_instances, match_rooms, true_rooms
from .model import load_checkpoint


def paint(scene: dict, rep, shape) -> np.ndarray:
    """벡터 결과를 다시 마스크로 그려 정답과 비교한다."""
    out = np.zeros(shape, np.uint8)
    px = lambda p: np.array(p) / rep.m_per_px + np.array(rep.origin_px)
    def bar(w, a, b, cls):
        s, e = np.array(w["start"]), np.array(w["end"])
        u = (e - s) / np.linalg.norm(e - s)
        half = np.array([abs(u[1]), abs(u[0])]) * w["thickness"] / 2
        p, q = px(s + u * a - half), px(s + u * b + half)
        x0, y0, x1, y1 = (int(round(v)) for v in (*p, *q))
        out[max(0, y0):max(0, y1), max(0, x0):max(0, x1)] = cls
    walls = {w["id"]: w for w in scene["walls"]}
    for w in walls.values():
        bar(w, 0, float(np.hypot(*np.subtract(w["end"], w["start"]))), C.WALL)
    for o in scene["openings"]:
        bar(walls[o["wall_id"]], o["offset"], o["offset"] + o["width"], C.WINDOW if o["type"] == "window" else C.DOOR)
    return out


def room_masks(scene: dict, rep, shape) -> list[np.ndarray]:
    out = []
    for r in scene["rooms"]:
        m = np.zeros(shape, np.uint8)
        cv2.fillPoly(m, [np.round(np.array(r["polygon"]) / rep.m_per_px + np.array(rep.origin_px)).astype(np.int32)], 1)
        out.append(m > 0)
    return out


def score(pred: np.ndarray, true: np.ndarray, vectorize=vectorize) -> tuple[dict, tuple | None]:
    """도면 한 장의 점수와 (scene, report)"""
    plans, rooms = drawings(true), true_rooms(true)
    solid = np.isin(true, (C.WALL, C.DOOR, C.WINDOW))
    row = dict(cm=confusion(pred, true), inst={c: match_instances(pred, true, c) for c in (C.DOOR, C.WINDOW)}, usable=False,
               vec=(0, int(solid.sum())), floors=len(plans), why=None, quality=0.0, seen=False)
    here = lambda plan: [r for r in rooms if (r & plan).sum() >= 0.5 * r.sum()]
    row["rooms"] = (0, 0, len(here(plans[0])) if plans else 0)
    try:
        scene, rep = vectorize(pred)  # 축척은 문 폭으로 가정. 여기서는 모양만 본다
    except ValueError as e:
        row["why"] = str(e)[:40]
        return row, None
    v = paint(scene, rep, true.shape) > 0
    row["vec"] = (int((v & solid).sum()), int((v | solid).sum()))
    row["quality"] = row["vec"][0] / max(1, row["vec"][1])
    # '보정 UI로 쓸 만하다'의 기준: 방의 85% 이상, 벽의 85% 이상을 설명
    row["usable"] = rep.room_coverage >= 0.85 and rep.wall_coverage >= 0.85
    if not row["usable"]:
        row["why"] = "방 누락" if rep.room_coverage < 0.85 else "벽 누락(기울어진 벽 등)"
    found = room_masks(scene, rep, true.shape)
    union = np.any(found, axis=0) if found else np.zeros(true.shape, bool)
    if plans:  # 벡터화는 한 층만 고르므로 그 층의 방만 비교한다
        want = here(max(plans, key=lambda p: (p & union).sum()))
        row["rooms"] = match_rooms(found, want)
        if want:
            floor = np.any(want, axis=0)
            row["seen"] = bool((floor & union).sum() >= 0.85 * floor.sum())
    return row, (scene, rep)


def summarize(rows: list[dict], rng: np.random.Generator, n_boot: int = 1000) -> dict:
    cms = np.stack([r["cm"] for r in rows])
    inst = {c: np.array([r["inst"][c] for r in rows]) for c in (C.DOOR, C.WINDOW)}
    ok = np.array([r["usable"] for r in rows], float)
    vec = np.stack([r["vec"] for r in rows])
    rooms = np.array([r["rooms"] for r in rows])
    seen = np.array([r["seen"] for r in rows], float)
    def stats(idx) -> dict:
        v = iou(cms[idx].sum(0))
        vt, vu = vec[idx].sum(0)
        tp, fp, fn = rooms[idx].sum(0).tolist()
        return {"벽 IoU": v[C.WALL], "문 IoU": v[C.DOOR], "창 IoU": v[C.WINDOW], "방 IoU": v[C.ROOM],
                "문 F1": f1(*inst[C.DOOR][idx].sum(0).tolist()), "창 F1": f1(*inst[C.WINDOW][idx].sum(0).tolist()),
                "벡터 벽 IoU": vt / vu if vu else float("nan"), "벡터화 성공률": ok[idx].mean(),
                "방 F1": f1(tp, fp, fn), "방 정밀도": tp / (tp + fp) if tp + fp else float("nan"),
                "방 재현율": tp / (tp + fn) if tp + fn else float("nan"), "방 인식 도면(정답 85%↑)": seen[idx].mean()}
    point = stats(np.arange(len(rows)))
    boots = [stats(rng.integers(0, len(rows), len(rows))) for _ in range(n_boot)]
    out = {}
    for k, v in point.items():
        b = np.array([s[k] for s in boots], float)
        lo, hi = np.nanpercentile(b, [2.5, 97.5]) if np.isfinite(b).any() else (np.nan, np.nan)
        out[k] = [None if not np.isfinite(x) else round(float(x), 4) for x in (v, lo, hi)]
    return out


def report(rows: list[dict], keys: list[str]) -> dict:
    """전체 결과는 예전과 같은 자리(metrics, failures)에 두고, 층별 집계를 groups에 더한다."""
    def part(rs: list[dict]) -> dict:
        return dict(n=len(rs), metrics=summarize(rs, np.random.default_rng(0)), failures=dict(Counter(r["why"] for r in rs if r["why"]).most_common()))
    groups = {"단일 층": [r for r in rows if r["floors"] <= 1], "다층": [r for r in rows if r["floors"] > 1]}
    plans = [dict(key=k, floors=r["floors"], usable=bool(r["usable"]), why=r["why"], rooms=list(r["rooms"]), seen=r["seen"], quality=round(r["quality"], 3)) for k, r in zip(keys, rows)]
    return dict(**part(rows), groups={k: part(v) for k, v in groups.items() if v}, plans=plans)


def print_report(result: dict) -> None:
    cols = {"전체": result, **result["groups"]}
    s = lambda x: "-" if x is None else f"{x:.3f}"
    print("| 지표 | " + " | ".join(f"{k} ({v['n']}장)" for k, v in cols.items()) + " |\n|" + "---|" * (len(cols) + 1))
    for m in result["metrics"]:
        print(f"| {m} | " + " | ".join("{} ({}~{})".format(*map(s, c["metrics"][m])) for c in cols.values()) + " |")
    print("괄호는 95% 신뢰구간")
    for k, c in cols.items():
        print(f"실패 원인({k}):", c["failures"] or "없음")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt")
    ap.add_argument("--gt", action="store_true", help="예측 대신 정답 마스크를 쓴다")
    ap.add_argument("--data", default="training/datasets/cubicasa5k")
    ap.add_argument("--split", default="test")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    if bool(a.ckpt) == a.gt:
        raise SystemExit("--ckpt와 --gt 중 하나만 지정하세요")
    out = a.out or (Path("training/runs/gt_vectorize") if a.gt else Path(a.ckpt).parent / f"eval_{Path(a.data).name}_{a.split}")
    (out / "good").mkdir(parents=True, exist_ok=True)
    (out / "bad").mkdir(exist_ok=True)
    model = None if a.gt else load_checkpoint(a.ckpt, "cuda" if torch.cuda.is_available() else "cpu")[0]
    ds = FloorplanDataset(a.data, a.split, train=False, limit=a.limit)
    rows = []
    for i in range(len(ds)):
        img, true = ds.load(i)
        pred = true if a.gt else predict_mask(model, img)
        row, result = score(pred, true)
        rows.append(row)
        view = draw_overlay(img, *result) if result else np.full_like(img, 255)
        folder = out / ("good" if row["usable"] else "bad")
        if len(list(folder.iterdir())) < 30:
            write_image(folder / f"{row['quality']:.2f}_{ds.keys[i]}.png", np.hstack([img, colorize(pred), view]))
        if (i + 1) % 50 == 0:
            print(f"  {i + 1}/{len(ds)}", flush=True)
    result = report(rows, ds.keys)
    result = dict(source="정답 마스크" if a.gt else a.ckpt, data=a.data, split=a.split, **result)
    (out / "metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n{result['source']} · {a.split} {len(rows)}장")
    print_report(result)
    print(f"그림: {out}")


if __name__ == "__main__":
    main()
