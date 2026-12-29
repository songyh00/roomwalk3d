import numpy as np
import pytest

from backend.floorplan import classes as C
from backend.floorplan.synthetic import degrade, random_plan, render
from backend.floorplan.validate import validate_scene
from backend.floorplan.vectorize import VectorizeError, _open_rooms, vectorize
from training.metrics import drawings, match_rooms, true_rooms


def rooms_found(plan, scene, rep, ppm, margin):
    k = rep.m_per_px
    ox, oy = rep.origin_px[0] * k - margin / ppm, rep.origin_px[1] * k - margin / ppm
    hit = 0
    for r in plan["rooms"]:
        for q in scene["rooms"]:
            xs, ys = [p[0] + ox for p in q["polygon"]], [p[1] + oy for p in q["polygon"]]
            if max(abs(a - b) for a, b in zip((min(xs), min(ys), max(xs), max(ys)), r)) < 0.1:
                hit += 1
                break
    return hit


@pytest.mark.parametrize("arcs,noise,need", [(False, 0, 1.0), (True, 0, 0.97), (False, 1, 0.97), (True, 1, 0.85)])
def test_recovers_rooms(arcs, noise, need):
    hit = total = 0
    for i in range(40):
        rng = np.random.default_rng(1000 + i)
        plan, ppm = random_plan(rng), rng.uniform(40, 110)
        _, mask, margin = render(plan, ppm, rng, arcs)
        if noise:
            mask = degrade(mask, rng, noise)
        scene, rep = vectorize(mask, area_m2=plan["area"])
        assert validate_scene(scene) == []
        assert abs(rep.m_per_px * ppm - 1) < 0.02 or noise or arcs
        hit += rooms_found(plan, scene, rep, ppm, margin)
        total += len(plan["rooms"])
    assert hit / total >= need


def sample():
    rng = np.random.default_rng(3)
    plan = random_plan(rng)
    _, mask, margin = render(plan, 60, rng)
    return plan, mask, margin


def test_reference_beats_area():
    plan, mask, m = sample()
    scene, rep = vectorize(mask, area_m2=999, reference=((m, m), (m + 60 * plan["size"][0], m), plan["size"][0]))
    assert scene["scale"]["source"] == "reference" and abs(rep.m_per_px - 1 / 60) < 1e-6


def test_wrong_area_is_flagged():
    plan, mask, _ = sample()
    _, rep = vectorize(mask, area_m2=plan["area"] * 4)
    assert any("문 폭" in w for w in rep.warnings)


def test_missing_entrance_gets_placeholder():
    mask = np.zeros((400, 500), np.uint8)
    mask[40:360, 40:460] = C.WALL
    mask[52:348, 52:448] = C.ROOM
    scene, rep = vectorize(mask, area_m2=20)
    assert sum(bool(o.get("is_entrance")) for o in scene["openings"]) == 1
    assert any("현관" in w for w in rep.warnings)


@pytest.mark.parametrize("mask", [np.zeros((100, 100), np.uint8), np.full((100, 100), C.ROOM, np.uint8)])
def test_hopeless_masks_raise(mask):
    with pytest.raises(VectorizeError):
        vectorize(mask, area_m2=20)


def flat():
    """벽 두께 10px, 방 두 칸(왼쪽 큰 방, 오른쪽 방)과 그 사이의 문"""
    m = np.zeros((500, 700), np.uint8)
    m[50:350, 50:450] = C.WALL
    m[60:340, 60:240] = m[60:340, 250:440] = C.ROOM
    m[150:210, 240:250] = C.DOOR
    return m


def test_small_room_is_kept():
    m = flat()
    m[60:110, 390:400] = m[100:110, 390:440] = C.WALL  # 40x40px 다용도실: 16t²
    scene, _ = vectorize(m, area_m2=20)
    assert len(scene["rooms"]) == 3


def test_wall_step_is_sealed():
    m = flat()
    m[200:350, 50:60] = C.ROOM  # 왼쪽 벽 아래쪽 절반이 15px 바깥으로 어긋나 있다
    m[195:350, 35:45] = C.WALL
    m[195:205, 35:60] = C.WALL
    m[205:340, 45:60] = C.ROOM
    m[340:350, 35:60] = C.WALL
    scene, rep = vectorize(m, area_m2=20)
    assert len(scene["rooms"]) == 2 and rep.room_coverage > 0.95


def test_room_outside_is_dropped_with_warning():
    m = flat()
    m[350:500, 50:700] = C.ROOM  # 모델이 집 밖을 방으로 칠했다
    scene, rep = vectorize(m, area_m2=20)
    assert len(scene["rooms"]) == 2 and rep.room_coverage > 0.95
    assert rep.outside_room > 0.3 and rep.broken_room == 0 and any("트인" in w for w in rep.warnings)


def test_broken_wall_is_not_hidden():
    m = flat()
    m[120:180, 440:450] = C.BACKGROUND  # 오른쪽 외벽이 6t만큼 끊겼다
    outside, broken = _open_rooms(np.isin(m, (C.WALL, C.DOOR)), m == C.ROOM, 10)
    assert broken[200, 350] and not outside.any()


def test_room_f1_counts_merged_room_as_miss():
    m = flat()
    true = true_rooms(m)
    assert len(true) == 2 and match_rooms(true, true) == (2, 0, 0)
    assert match_rooms([true[0] | true[1]], true) in [(1, 0, 1), (0, 1, 2)]
    two = np.hstack([m, m])
    assert len(drawings(two)) == 2
