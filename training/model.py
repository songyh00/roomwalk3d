from __future__ import annotations

from pathlib import Path

import segmentation_models_pytorch as smp
import torch

from backend.floorplan import classes as C


def build(encoder: str, weights: str | None) -> torch.nn.Module:
    return smp.Unet(encoder, encoder_weights=weights, in_channels=3, classes=C.NUM_CLASSES)


def load_checkpoint(path: str | Path, device: str | torch.device = "cpu") -> tuple[torch.nn.Module, dict]:
    ck = torch.load(path, map_location=device, weights_only=True)
    model = build(ck["config"]["encoder"], None)
    model.load_state_dict(ck["model"])
    return model.to(device).eval(), ck
