"""평면도 그림 -> 마스크 -> Scene JSON

    python -m backend.floorplan.infer plan.png --ckpt training/runs/exp_a/best.pt --area 19.8 --out scene.json --overlay overlay.png
"""
from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

import cv2
import numpy as np
import torch

from training.data import to_tensor
from training.model import load_checkpoint

from .vectorize import add_scale_args, colorize, draw_overlay, read_image, scale_kwargs, vectorize, write_image


@torch.inference_mode()
def predict_mask(model: torch.nn.Module, image: np.ndarray, long_side: int = 1024) -> np.ndarray:
    """원본 크기의 클래스 마스크. 학습과 같은 해상도(긴 변 1024)로 맞춰 추론한다."""
    device = next(model.parameters()).device
    h, w = image.shape[:2]
    k = long_side / max(h, w)
    k = min(k, 2.0)  # 아주 작은 그림을 지나치게 키우지 않는다
    small = cv2.resize(image, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_CUBIC)
    sh, sw = small.shape[:2]
    x = to_tensor(cv2.copyMakeBorder(small, 0, -sh % 32, 0, -sw % 32, cv2.BORDER_CONSTANT, value=(255, 255, 255)))[None].to(device)
    with torch.autocast(device.type, torch.float16, enabled=device.type == "cuda"):
        logits = model(x)
    logits = torch.nn.functional.interpolate(logits.float()[..., :sh, :sw], size=(h, w), mode="bilinear", align_corners=False)
    return logits[0].argmax(0).byte().cpu().numpy()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("image")
    ap.add_argument("--ckpt", required=True)
    add_scale_args(ap)
    ap.add_argument("--out", default="scene.json")
    ap.add_argument("--overlay")
    ap.add_argument("--save-mask", help="예측 마스크(클래스 번호) 저장 경로")
    a = ap.parse_args()
    model, _ = load_checkpoint(a.ckpt, "cuda" if torch.cuda.is_available() else "cpu")
    image = read_image(a.image)
    mask = predict_mask(model, image)
    if a.save_mask:
        write_image(a.save_mask, mask)
    try:
        scene, rep = vectorize(mask, name=Path(a.image).stem, **scale_kwargs(a))
    except ValueError as e:
        if a.overlay:
            write_image(a.overlay, cv2.addWeighted(image, 0.4, colorize(mask), 0.6, 0))
        raise SystemExit(f"벡터화 실패: {e}")
    Path(a.out).write_text(json.dumps(scene, ensure_ascii=False, indent=2), encoding="utf-8")
    if a.overlay:
        write_image(a.overlay, draw_overlay(image, scene, rep))
    print(json.dumps(asdict(rep), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
