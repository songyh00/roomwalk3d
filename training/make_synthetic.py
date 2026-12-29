"""데이터를 받기 전에 학습 코드가 도는지 확인하는 합성 데이터. 성능 비교에는 쓰지 않는다.

    python -m training.make_synthetic --n 200
"""
import argparse
import json
from pathlib import Path

import numpy as np

from backend.floorplan.synthetic import random_plan, render
from backend.floorplan.vectorize import write_image


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--n", type=int, default=200)
    ap.add_argument("--out", type=Path, default=Path("training/datasets/synthetic"))
    a = ap.parse_args()
    manifest = {"train": [], "val": [], "test": []}
    for d in ("images", "masks"):
        (a.out / d).mkdir(parents=True, exist_ok=True)
    for i in range(a.n):
        rng = np.random.default_rng(i)
        img, mask, _ = render(random_plan(rng), rng.uniform(50, 90), rng)
        key = f"synthetic_{i}"
        write_image(a.out / "images" / f"{key}.png", img)
        write_image(a.out / "masks" / f"{key}.png", mask)
        manifest["val" if i % 10 == 0 else "test" if i % 10 == 1 else "train"].append(key)
    (a.out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    print({k: len(v) for k, v in manifest.items()}, a.out)


if __name__ == "__main__":
    main()
