from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np
import torch
from torch.utils.data import Dataset

from backend.floorplan import classes as C
from backend.floorplan.vectorize import read_image

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


# 정답이 일부만 있는 도면의 표시. 값은 '이 중 하나'라는 뜻이다
NOT_OPENING, INSIDE, NOT_ROOM = 7, 8, 9
ALLOWED = {
    NOT_OPENING: [C.BACKGROUND, C.ROOM, C.STAIRS, C.FIXTURE],              # 벽·문·창만 표시된 도면의 나머지
    INSIDE: [C.ROOM, C.STAIRS, C.FIXTURE],                                 # 공간만 표시된 도면의 방 안
    NOT_ROOM: [C.BACKGROUND, C.WALL, C.DOOR, C.WINDOW],                    # 공간만 표시된 도면의 방 밖
}


def encode_partial(mask: np.ndarray, kind: str) -> np.ndarray:
    """prepare_aihub의 마스크를 학습용 표시로"""
    if kind == "SPA":
        return np.where(mask > 0, INSIDE, NOT_ROOM).astype(np.uint8)
    return np.where(mask == 0, NOT_OPENING, mask).astype(np.uint8)


def to_tensor(bgr: np.ndarray) -> torch.Tensor:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    return torch.from_numpy(((rgb - MEAN) / STD).transpose(2, 0, 1).copy())


def _style(img: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """매물 도면에서 흔한 변화: 저해상도, JPEG, 흑백, 색조, 흐림, 반전 없는 밝기 변화"""
    if rng.random() < 0.5:
        img = np.clip(img.astype(np.float32) * rng.uniform(0.75, 1.15) + rng.uniform(-20, 20) * (rng.random(3) if rng.random() < 0.5 else 1), 0, 255).astype(np.uint8)
    if rng.random() < 0.2:
        img = cv2.cvtColor(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR)
    if rng.random() < 0.3:
        h, w = img.shape[:2]
        k = rng.uniform(0.45, 0.9)
        img = cv2.resize(cv2.resize(img, (int(w * k), int(h * k)), interpolation=cv2.INTER_AREA), (w, h), interpolation=cv2.INTER_LINEAR)
    if rng.random() < 0.15:
        img = cv2.GaussianBlur(img, (3, 3), 0)
    if rng.random() < 0.4:
        img = cv2.imdecode(cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, int(rng.integers(35, 90))])[1], cv2.IMREAD_COLOR)
    return img


class FloorplanDataset(Dataset):
    """train=True면 무작위 크롭, 아니면 32의 배수로 채운 전체 그림."""

    def __init__(self, root: str | Path, split: str, crop: int = 512, train: bool = True, opening_prob: float = 0.5, limit: int | None = None, skip_outdoor: bool = False):
        self.root = Path(root)
        path = self.root / "manifest.json"
        if not path.exists():
            raise SystemExit(f"{path}가 없습니다. training.prepare_cubicasa를 먼저 실행하세요")
        found = json.loads(path.read_text(encoding="utf-8"))
        self.kinds: dict[str, str] = {}  # prepare_aihub로 만든 데이터만 채워진다
        if isinstance(found, list):
            found = [r for r in found if r["split"] == split]
            self.kinds = {r["key"]: r["kind"] for r in found}
            self.weights = {r["key"]: r["weight"] for r in found}
            self.keys = [r["key"] for r in found][:limit]
        else:
            self.keys = found[split][:limit]
        self.skip_outdoor = skip_outdoor
        if skip_outdoor and not (self.root / "outdoor").is_dir():
            raise SystemExit("야외 자리가 없습니다. training.prepare_cubicasa --outdoor를 먼저 실행하세요")
        if not self.keys:
            raise SystemExit(f"{split} 데이터가 비어 있습니다: {root}")
        self.crop, self.train, self.p = crop, train, opening_prob

    def __len__(self) -> int:
        return len(self.keys)

    def load(self, i: int) -> tuple[np.ndarray, np.ndarray]:
        k = self.keys[i]
        img, mask = read_image(self.root / "images" / f"{k}.png"), read_image(self.root / "masks" / f"{k}.png", cv2.IMREAD_UNCHANGED)
        if k in self.kinds:
            mask = encode_partial(mask, self.kinds[k])
        elif self.skip_outdoor and (outdoor := self.root / "outdoor" / f"{k}.png").exists():
            mask = np.where((read_image(outdoor, cv2.IMREAD_UNCHANGED) > 0) & (mask == C.BACKGROUND), C.IGNORE, mask).astype(np.uint8)
        return img, mask

    def __getitem__(self, i: int):
        img, mask = self.load(i)
        if not self.train:
            h, w = mask.shape
            pad = (0, -h % 32, 0, -w % 32)
            img = cv2.copyMakeBorder(img, *pad, cv2.BORDER_CONSTANT, value=(255, 255, 255))
            mask = cv2.copyMakeBorder(mask, *pad, cv2.BORDER_CONSTANT, value=C.IGNORE)
            return to_tensor(img), torch.from_numpy(mask.astype(np.int64)), self.keys[i]
        # torch 시드에서 뽑아야 worker와 epoch마다 다른 증강이 된다
        rng = np.random.default_rng(int(torch.randint(0, 2**31 - 1, (1,))))
        s = rng.uniform(0.7, 1.4)
        size = (max(1, round(mask.shape[1] * s)), max(1, round(mask.shape[0] * s)))
        img = cv2.resize(img, size, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_LINEAR)
        mask = cv2.resize(mask, size, interpolation=cv2.INTER_NEAREST)
        n = self.crop
        h, w = mask.shape
        pad = (0, max(0, n - h), 0, max(0, n - w))
        img = cv2.copyMakeBorder(img, *pad, cv2.BORDER_CONSTANT, value=(255, 255, 255))
        mask = cv2.copyMakeBorder(mask, *pad, cv2.BORDER_CONSTANT, value=C.IGNORE)
        h, w = mask.shape
        y, x = int(rng.integers(0, h - n + 1)), int(rng.integers(0, w - n + 1))
        if rng.random() < self.p:
            ys, xs = np.nonzero((mask == C.DOOR) | (mask == C.WINDOW))
            if len(ys):
                j = int(rng.integers(len(ys)))
                y = int(np.clip(ys[j] - rng.integers(n // 4, 3 * n // 4), 0, h - n))
                x = int(np.clip(xs[j] - rng.integers(n // 4, 3 * n // 4), 0, w - n))
        img, mask = img[y:y + n, x:x + n], mask[y:y + n, x:x + n]
        r = int(rng.integers(4))
        img, mask = np.rot90(img, r), np.rot90(mask, r)
        if rng.random() < 0.5:
            img, mask = img[:, ::-1], mask[:, ::-1]
        return to_tensor(_style(np.ascontiguousarray(img), rng)), torch.from_numpy(mask.astype(np.int64).copy()), self.keys[i]
