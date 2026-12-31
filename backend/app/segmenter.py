"""학습된 분할 모델을 한 번만 올려 두고 함께 쓴다. GPU가 없거나 쓰지 못하면 CPU로 돌린다."""
from __future__ import annotations

import logging
import os
import threading
from pathlib import Path

import numpy as np
import torch

from backend.floorplan.infer import predict_mask
from training.model import load_checkpoint

ROOT = Path(__file__).resolve().parents[2]
CKPT_ENV = "ROOMWALK_CKPT"
DEFAULT_CKPTS = ("training/runs/exp_b/best.pt", "training/runs/exp_a/best.pt")  # 앞에서부터 있는 것을 쓴다. exp_b는 한국 도면까지, exp_a는 CubiCasa5K만 학습
log = logging.getLogger("uvicorn.error")


class ModelUnavailable(RuntimeError):
    """체크포인트가 없거나 읽을 수 없다."""


def checkpoint_path() -> Path:
    """상대 경로는 서버를 켠 위치가 아니라 프로젝트 루트를 기준으로 한다."""
    if chosen := os.environ.get(CKPT_ENV):
        return ROOT / Path(chosen).expanduser()
    return next((p for c in DEFAULT_CKPTS if (p := ROOT / c).is_file()), ROOT / DEFAULT_CKPTS[-1])


class Segmenter:
    def __init__(self, path: Path):
        self.path = path
        self._model: torch.nn.Module | None = None
        self._lock = threading.Lock()  # 여러 요청이 모델을 두 번 올리거나 GPU 메모리를 동시에 쓰지 않게

    @property
    def device(self) -> str | None:
        model = self._model
        return next(model.parameters()).device.type if model is not None else None

    def load(self) -> None:
        with self._lock:
            self._load()

    def _load(self) -> torch.nn.Module:
        if self._model is not None:
            return self._model
        if not self.path.is_file():
            raise ModelUnavailable(f"체크포인트가 없습니다: {self.path}")
        try:
            model = load_checkpoint(self.path, "cpu")[0]
        except Exception as e:  # 손상된 파일은 종류에 따라 온갖 예외가 난다
            raise ModelUnavailable(f"체크포인트를 읽을 수 없습니다: {self.path} ({type(e).__name__})") from e
        if torch.cuda.is_available():
            try:
                model = model.to("cuda")
            except RuntimeError as e:  # 메모리 부족, 드라이버 문제
                log.warning("GPU에 모델을 올리지 못해 CPU를 씁니다: %s", e)
                model = model.to("cpu")
        self._model = model
        log.info("분할 모델 준비 완료: %s (%s)", self.path, self.device)
        return model

    def predict(self, image: np.ndarray) -> np.ndarray:
        with self._lock:
            model = self._load()
            try:
                return predict_mask(model, image)
            except torch.cuda.OutOfMemoryError:
                log.warning("GPU 메모리가 부족해 이 요청은 CPU로 처리합니다")
            try:
                model.to("cpu")
                torch.cuda.empty_cache()
                return predict_mask(model, image)
            finally:
                try:
                    model.to("cuda")  # 다음 요청은 다시 GPU로
                except RuntimeError:
                    model.to("cpu")
                    log.warning("GPU로 돌아가지 못해 계속 CPU를 씁니다")
