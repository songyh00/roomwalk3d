"""평면도 분할 학습 (MiT + U-Net)

    python -m training.train --config training/configs/exp_a.yaml --find-batch   # 메모리 확인
    python -m training.train --config training/configs/exp_a.yaml                # 학습
    python -m training.train --config training/configs/exp_a.yaml --resume       # 이어서
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import random
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
import yaml
from torch.utils.data import ConcatDataset, DataLoader, WeightedRandomSampler

from backend.floorplan import classes as C

from .data import ALLOWED, INSIDE, NOT_ROOM, FloorplanDataset
from .metrics import confusion, iou
from .model import build


def loss_fn(logits: torch.Tensor, target: torch.Tensor, weights: torch.Tensor, dice_classes: list[int]) -> torch.Tensor:
    logits = logits.float()  # fp16에서 합이 넘치지 않도록 손실은 fp32로 계산한다
    full = target < C.NUM_CLASSES
    hard = torch.where(full, target, C.IGNORE)
    total, norm = F.cross_entropy(logits, hard, weight=weights, ignore_index=C.IGNORE, reduction="sum"), weights[target[full]].sum()
    logp = logits.log_softmax(1).movedim(1, -1)
    for code, classes in ALLOWED.items():  # 정답이 일부만 있는 도면: 허용된 클래스들의 확률 합을 높인다
        m = target == code
        if m.any():
            w = weights[classes].min()
            total, norm = total - w * logp[m][:, classes].logsumexp(1).sum(), norm + w * m.sum()
    ce = total / norm.clamp(min=1e-6)
    valid = (target != C.IGNORE) & (target != NOT_ROOM)  # NOT_ROOM은 벽인지 바깥인지 모른다
    prob = logits.softmax(1)
    dice = []
    for c in dice_classes:
        p, t = prob[:, c][valid], (target[valid] == c).float()
        if t.any():
            dice.append(1 - (2 * (p * t).sum() + 1) / (p.sum() + t.sum() + 1))
    return ce + (torch.stack(dice).mean() if dice else 0)


@torch.inference_mode()
def validate(model, loader, device, amp: bool) -> np.ndarray:
    model.eval()
    cm = np.zeros((C.NUM_CLASSES,) * 2, np.int64)
    for x, y, _ in loader:
        with torch.autocast(device.type, torch.float16, enabled=amp):
            pred = model(x.to(device)).argmax(1)
        cm += confusion(pred[0].cpu().numpy(), y[0].numpy())
    return cm


@torch.inference_mode()
def validate_partial(model, loader, device, amp: bool) -> dict[str, float]:
    """한국 도면(정답이 일부만 있음)의 벽·문·창·방 IoU"""
    model.eval()
    cm, inter, union = np.zeros((C.NUM_CLASSES,) * 2, np.int64), 0, 0
    for x, y, _ in loader:
        with torch.autocast(device.type, torch.float16, enabled=amp):
            pred = model(x.to(device)).argmax(1)[0].cpu().numpy()
        true = y[0].numpy()
        if (true == INSIDE).any():
            p, t, ok = np.isin(pred, ALLOWED[INSIDE]), true == INSIDE, true != C.IGNORE
            inter, union = inter + int((p & t).sum()), union + int(((p | t) & ok).sum())
        else:
            cm += confusion(np.where(np.isin(pred, (C.WALL, C.DOOR, C.WINDOW)), pred, 0), np.where((true < C.NUM_CLASSES) | (true == C.IGNORE), true, 0))
    v = iou(cm)
    return {"wall": float(v[C.WALL]), "door": float(v[C.DOOR]), "window": float(v[C.WINDOW]), "room": inter / max(1, union)}


def find_batch(cfg: dict, device: torch.device) -> None:
    """실제 학습 1스텝을 돌려 11GB에 들어가는 배치 크기를 찾는다."""
    if device.type != "cuda":
        raise SystemExit("--find-batch는 GPU에서만 의미가 있습니다")
    total = torch.cuda.get_device_properties(0).total_memory / 2**30
    print(f"{torch.cuda.get_device_name(0)} {total:.1f}GB")
    model = build(cfg["encoder"], None).to(device).train()
    opt = torch.optim.AdamW(model.parameters(), 1e-5)
    scaler = torch.amp.GradScaler("cuda", enabled=cfg["amp"])
    w = torch.tensor(cfg["class_weights"], device=device)
    for b in (2, 4, 6, 8, 10, 12, 16):
        try:
            torch.cuda.reset_peak_memory_stats()
            for _ in range(3):
                x = torch.randn(b, 3, cfg["crop"], cfg["crop"], device=device)
                y = torch.randint(0, C.NUM_CLASSES, (b, cfg["crop"], cfg["crop"]), device=device)
                with torch.autocast("cuda", torch.float16, enabled=cfg["amp"]):
                    out = model(x)
                scaler.scale(loss_fn(out, y, w, cfg["dice_classes"])).backward()
                scaler.step(opt); scaler.update(); opt.zero_grad(set_to_none=True)
            peak = torch.cuda.max_memory_reserved() / 2**30
            print(f"batch {b:2d}: {peak:.1f}GB {'권장 범위' if peak < 0.85 * total else '여유 부족'}")
        except torch.cuda.OutOfMemoryError:
            print(f"batch {b:2d}: 메모리 부족")
            break


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", required=True)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--find-batch", action="store_true")
    ap.add_argument("--steps", type=int, help="이만큼만 돌리고 멈춘다(시간 측정·점검용)")
    ap.add_argument("--set", nargs="*", default=[], metavar="KEY=VALUE", help="설정 덮어쓰기. 예: --set batch=4 accumulate=2")
    a = ap.parse_args()
    cfg = yaml.safe_load(Path(a.config).read_text(encoding="utf-8"))
    for kv in a.set:
        k, _, v = kv.partition("=")
        if k not in cfg:
            raise SystemExit(f"없는 설정입니다: {k}")
        cfg[k] = yaml.safe_load(v)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    cfg["amp"] = bool(cfg["amp"] and device.type == "cuda")
    if a.find_batch:
        return find_batch(cfg, device)
    if device.type == "cpu":
        print("경고: GPU를 찾지 못해 CPU로 돕니다. python -c \"import torch; print(torch.cuda.is_available())\"를 확인하세요")
    random.seed(cfg["seed"]); np.random.seed(cfg["seed"]); torch.manual_seed(cfg["seed"])
    torch.backends.cudnn.benchmark = True

    run = Path("training/runs") / cfg["name"]
    run.mkdir(parents=True, exist_ok=True)
    last = run / "last.pt"
    if last.exists() and not a.resume:
        raise SystemExit(f"{last}가 이미 있습니다. 이어서 하려면 --resume, 새로 하려면 --set name=다른이름")

    partial = cfg.get("partial")  # 정답이 일부만 있는 데이터(한국 도면)를 섞을 때만
    train = FloorplanDataset(cfg["data"], "train", cfg["crop"], True, cfg["opening_crop_prob"], skip_outdoor=bool(partial))
    sampler, partial_val = None, None
    if partial:
        extra = FloorplanDataset(partial["data"], "train", cfg["crop"], True, cfg["opening_crop_prob"])
        kinds = [extra.kinds[k] for k in extra.keys]
        odds = np.array([extra.weights[k] for k in extra.keys])
        for kind in ("STR", "SPA"):  # 두 종류를 같은 비율로
            m = np.array([k == kind for k in kinds])
            odds[m] *= partial["share"] / 2 / odds[m].sum()
        odds = [(1 - partial["share"]) / len(train)] * len(train) + odds.tolist()
        train = ConcatDataset([train, extra])
        sampler = WeightedRandomSampler(odds, partial["samples_per_epoch"], replacement=True)
        partial_val = FloorplanDataset(partial["data"], "val", train=False)
    val = FloorplanDataset(cfg["data"], "val", train=False)
    if len(train) < cfg["batch"]:
        raise SystemExit("학습 데이터가 배치보다 적습니다")
    loader = DataLoader(train, cfg["batch"], shuffle=sampler is None, sampler=sampler, num_workers=cfg["workers"], pin_memory=device.type == "cuda", drop_last=True, persistent_workers=cfg["workers"] > 0)
    val_loader = DataLoader(val, 1, num_workers=min(2, cfg["workers"]))
    partial_loader = DataLoader(partial_val, 1, num_workers=min(2, cfg["workers"])) if partial else None
    acc = max(1, cfg["accumulate"])
    per_epoch = max(1, len(loader) // acc)
    total = per_epoch * cfg["epochs"]

    model = build(cfg["encoder"], None if (a.resume or cfg["init"]) else cfg["encoder_weights"]).to(device)
    enc = list(model.encoder.parameters())
    dec = [p for n, p in model.named_parameters() if not n.startswith("encoder.")]
    opt = torch.optim.AdamW([dict(params=enc, lr=cfg["lr_encoder"]), dict(params=dec, lr=cfg["lr_decoder"])], weight_decay=cfg["weight_decay"])
    warm = min(cfg["warmup_steps"], max(1, total // 10))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min((s + 1) / warm, 0.5 * (1 + math.cos(math.pi * min(1, s / total)))))
    scaler = torch.amp.GradScaler("cuda", enabled=cfg["amp"])
    weights = torch.tensor(cfg["class_weights"], device=device, dtype=torch.float32)
    start, step, best = 0, 0, -1.0
    if a.resume:
        if not last.exists():
            raise SystemExit(f"이어서 할 파일이 없습니다: {last}")
        ck = torch.load(last, map_location=device, weights_only=True)
        model.load_state_dict(ck["model"]); opt.load_state_dict(ck["opt"]); sched.load_state_dict(ck["sched"]); scaler.load_state_dict(ck["scaler"])
        start, step, best = ck["epoch"] + 1, ck["step"], ck["best"]
        print(f"{start}번째 에폭부터 이어서 학습합니다")
    elif cfg["init"]:
        model.load_state_dict(torch.load(cfg["init"], map_location=device, weights_only=True)["model"])
        print(f"시작 가중치: {cfg['init']}")
    (run / "config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"{cfg['name']}: 학습 {len(train)}, 검증 {len(val)}, 배치 {cfg['batch']}×{acc}, 총 {total} 스텝, {device}")

    began = step
    for epoch in range(start, cfg["epochs"]):
        model.train()
        t0, seen, skipped, done = time.time(), [], 0, 0
        opt.zero_grad(set_to_none=True)
        for i, (x, y, _) in enumerate(loader):
            if i >= per_epoch * acc:
                break
            x, y = x.to(device, non_blocking=True), y.to(device, non_blocking=True)
            with torch.autocast(device.type, torch.float16, enabled=cfg["amp"]):
                out = model(x)
            loss = loss_fn(out, y, weights, cfg["dice_classes"])
            if not torch.isfinite(loss):
                skipped += 1
                if skipped > 20:
                    raise SystemExit("손실이 계속 nan입니다. --set amp=false 또는 lr_decoder를 낮춰 보세요")
                continue
            scaler.scale(loss / acc).backward()
            seen.append(loss.item())
            if (i + 1) % acc == 0:
                scaler.unscale_(opt)
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                before = scaler.get_scale()
                scaler.step(opt); scaler.update()
                opt.zero_grad(set_to_none=True)
                if scaler.get_scale() >= before:  # fp16 넘침으로 건너뛴 스텝은 세지 않는다
                    sched.step()
                step += 1; done += 1
                if done == 1:
                    t0 = time.time()  # 첫 스텝은 준비 시간이 섞여 제외
                elif done % 50 == 0 or step - began == a.steps:
                    sec = (time.time() - t0) / (done - 1)
                    print(f"  [{epoch + 1}/{cfg['epochs']}] {done}/{per_epoch} 손실 {np.mean(seen[-50 * acc:]):.3f}  {sec:.2f}초/스텝  남은 학습 약 {sec * (total - step) / 3600:.1f}시간(검증 제외)", flush=True)
                if a.steps and step - began >= a.steps:
                    print("지정한 스텝만 돌리고 멈춥니다(저장하지 않음)")
                    return
        row = dict(epoch=epoch + 1, loss=round(float(np.mean(seen)), 4) if seen else "")
        better = False
        if (epoch + 1) % cfg["val_every"] == 0 or epoch + 1 == cfg["epochs"]:
            v = iou(validate(model, val_loader, device, cfg["amp"]))
            score = float(np.nanmean(v[[C.WALL, C.DOOR, C.WINDOW]]))
            row |= {f"iou_{n}": round(float(q), 4) for n, q in zip(C.NAMES, v)} | dict(score=round(score, 4))
            if partial:  # 두 데이터의 평균으로 고른다. 한쪽만 좋아지는 모델을 피하려고
                k = validate_partial(model, partial_loader, device, cfg["amp"])
                row |= {f"kr_{n}": round(q, 4) for n, q in k.items()}
                score = (score + float(np.mean(list(k.values())))) / 2
                row["score"] = round(score, 4)
                print("  한국 도면: " + "  ".join(f"{n} {q:.3f}" for n, q in k.items()), flush=True)
            better, best = score > best, max(best, score)
            print(f"에폭 {epoch + 1}: 손실 {row['loss']}  벽 {v[C.WALL]:.3f}  문 {v[C.DOOR]:.3f}  창 {v[C.WINDOW]:.3f}  평균 {score:.3f}{' ★ 최고' if better else ''}", flush=True)
        log = run / "log.csv"
        fields = ["epoch", "loss", *[f"iou_{n}" for n in C.NAMES], *([f"kr_{n}" for n in ("wall", "door", "window", "room")] if partial else []), "score"]
        fresh = not log.exists()
        with log.open("a", newline="", encoding="utf-8") as fp:
            w = csv.DictWriter(fp, fields)
            if fresh:
                w.writeheader()
            w.writerow(row)
        state = dict(model=model.state_dict(), config=cfg, epoch=epoch, best=best)
        if better:
            torch.save(state, run / "best.pt")
        tmp = run / "last.tmp"  # 저장 중에 꺼져도 이전 last.pt가 남는다
        torch.save(state | dict(opt=opt.state_dict(), sched=sched.state_dict(), scaler=scaler.state_dict(), step=step), tmp)
        tmp.replace(last)
    print(f"완료. 최고 점수 {best:.3f} → {run / 'best.pt'}")


if __name__ == "__main__":
    main()
