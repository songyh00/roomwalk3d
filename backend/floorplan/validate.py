"""Scene JSON v1.2 검사. frontend/src/lib/validate.ts 와 같은 규칙을 유지할 것."""
from __future__ import annotations

import json
import math
from pathlib import Path

from jsonschema import Draft202012Validator

SCHEMA = Path(__file__).resolve().parents[2] / "shared" / "scene.schema.json"
_validator = Draft202012Validator(json.loads(SCHEMA.read_text(encoding="utf-8")))


def validate_scene(scene: dict) -> list[str]:
    errors = [f"/{'/'.join(map(str, e.absolute_path))} {e.message}" for e in _validator.iter_errors(scene)]
    if errors:
        return errors
    ids = [x["id"] for k in ("walls", "openings", "rooms", "furniture") for x in scene[k]]
    errors += [f"id 중복: {i}" for i in sorted({i for i in ids if ids.count(i) > 1})]
    walls = {w["id"]: math.dist(w["start"], w["end"]) for w in scene["walls"]}
    for wid, length in walls.items():
        ops = sorted((o for o in scene["openings"] if o["wall_id"] == wid), key=lambda o: o["offset"])
        for a, b in zip([None, *ops], ops):
            if b["offset"] + b["width"] > length + 1e-6:
                errors.append(f"{b['id']}: 벽 {wid} 밖으로 나갑니다")
            if a and a["offset"] + a["width"] > b["offset"] + 1e-6:
                errors.append(f"{b['id']}: {a['id']}과 겹칩니다")
    errors += [f"{o['id']}: 벽 {o['wall_id']}이 없습니다" for o in scene["openings"] if o["wall_id"] not in walls]
    n = sum(bool(o.get("is_entrance")) for o in scene["openings"])
    if n != 1:
        errors.append(f"현관은 정확히 1개여야 합니다 (현재 {n}개)")
    rooms = {r["id"] for r in scene["rooms"]}
    errors += [f"{f['id']}: 방 {f['room_id']}이 없습니다" for f in scene["furniture"] if f["room_id"] not in rooms]
    return errors
