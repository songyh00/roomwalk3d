import numpy as np

from backend.floorplan import classes as C
from training.evaluate_aihub import score_rooms, score_structure
from training.prepare_aihub import merge_rooms, opening_band, structure_mask


def box(x0, y0, x1, y1):
    return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], np.int32)


def wall_with_gap():
    w = np.zeros((300, 400), bool)
    w[100:112, 20:150] = w[100:112, 220:380] = True
    return w


def test_door_swing_is_cut_to_the_wall_gap():
    # 문 상자는 벽 위쪽으로 열리거나 아래쪽으로 열린다. 벽 속 자리는 같다
    for y0, y1 in ((100, 170), (42, 112), (30, 100)):
        x0, a, x1, b = opening_band(wall_with_gap(), (150, y0, 220, y1))
        assert (x0, x1) == (150, 220) and abs(a - 100) <= 1 and abs(b - 112) <= 1


def test_vertical_wall_and_corner():
    x0, a, x1, b = opening_band(wall_with_gap().T, (100, 150, 170, 220))
    assert (a, b) == (150, 220) and abs(x0 - 100) <= 1 and abs(x1 - 112) <= 1
    w = wall_with_gap()
    w[100:290, 138:150] = True  # 문 바로 옆에 직각 벽이 있어도 가로 벽을 고른다
    assert opening_band(w, (150, 100, 220, 170))[1::2] == (100, 112)


def test_door_without_wall_is_ignored():
    assert opening_band(np.zeros((300, 400), bool), (150, 100, 220, 170)) is None
    m, stat = structure_mask((300, 400), [(C.DOOR, box(150, 100, 220, 170))])
    assert stat["제외"] == 1 and m[130, 180] == C.IGNORE and not (m == C.DOOR).any()
    # 채점에서 빠진 자리에 무엇을 예측하든 점수는 같다
    pred = np.zeros_like(m)
    pred[110:160, 160:210] = C.DOOR
    assert score_structure(pred, m)["inst"][C.DOOR] == (0, 0, 0) and score_structure(pred, m)["cm"][0, C.DOOR] == 0


def test_open_plan_rooms_merge_but_walls_and_corners_do_not():
    rooms = merge_rooms([box(20, 20, 120, 120), box(122, 20, 220, 120), box(20, 140, 120, 240), box(222, 122, 300, 240)], (300, 400))
    assert rooms[60, 60] == rooms[60, 160] != 0
    assert len({int(rooms[60, 60]), int(rooms[200, 60]), int(rooms[200, 260])}) == 3


def test_room_score_on_a_perfect_plan():
    pred = np.zeros((400, 500), np.uint8)
    pred[40:360, 40:460] = C.WALL
    pred[52:348, 52:240] = pred[52:348, 252:448] = C.ROOM
    pred[150:200, 240:252] = C.DOOR
    pred[348:360, 100:160] = C.DOOR
    true = np.zeros((400, 500), np.uint16)
    true[52:348, 52:240], true[52:348, 252:448] = 1, 2
    row, result = score_rooms(pred, true)
    assert result and row["rooms"] == (2, 0, 0) and row["seen"] and row["inter"] == row["union"]
