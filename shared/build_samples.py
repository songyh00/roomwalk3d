"""프리셋과 수작업 샘플 Scene을 생성한다. 실행: python shared/build_samples.py"""
import json
from pathlib import Path

HERE = Path(__file__).parent


def swing(id, label, span, hinge):
    return dict(id=id, kind="swing", label=label, side="front", span=span, hinge=hinge, max_angle=90, required=True)


def access(depth):
    return dict(id="access", kind="access", label="앞 공간", side="front", span=[0, 1], depth=depth, required=False)


def preset(type, label, w, d, h, clearances, locked=False):
    """locked=True: 배수구처럼 위치가 정해지는 가구라 자동 배치가 옮기지 않는 것이 기본값"""
    return dict(type=type, label=label, size=dict(w=w, d=d, h=h), locked=locked, clearances=clearances)


PRESETS = [
    preset("bed_single", "싱글 침대", 1.0, 2.0, 0.45, []),
    preset("bed_super_single", "슈퍼싱글 침대", 1.1, 2.0, 0.45, []),
    preset("desk_chair", "책상+의자", 1.2, 0.6, 0.73,
           [dict(id="chair", kind="pull", label="의자 빼기", side="front", span=[0.28, 0.72], depth=0.6, required=True)]),
    preset("wardrobe_2door", "2도어 옷장", 0.8, 0.6, 2.0,
           [swing("door_l", "왼쪽 문", [0, 0.5], "start"), swing("door_r", "오른쪽 문", [0.5, 1], "end")]),
    preset("fridge", "원룸용 냉장고", 0.55, 0.6, 1.6,
           [swing("door", "문", [0, 1], "end")]),
    preset("washer_drum", "드럼세탁기", 0.6, 0.6, 0.85,
           [swing("door", "문", [0.15, 0.85], "start"), access(0.5)], locked=True),
    preset("hanger", "행거/수납장", 0.9, 0.45, 1.7, [access(0.5)]),
]
BY_TYPE = {p["type"]: p for p in PRESETS}


def item(id, type, center, yaw, room):
    p = BY_TYPE[type]
    return dict(id=id, type=type, label=p["label"], room_id=room, center=center, yaw=yaw, size=p["size"], mirrored=False,
                fixed=False, locked=p["locked"], clearances=p["clearances"], source="manual")


SAMPLE = dict(
    version="1.2",
    name="6평 원룸 (수작업 샘플)",
    scale=dict(m_per_px=None, source="manual", area_m2=19.8, reference=None),
    ceiling_height=dict(value=2.3, source="default"),
    walls=[
        dict(id="w_top", start=[-0.075, -0.075], end=[3.675, -0.075], thickness=0.15),
        dict(id="w_right", start=[3.675, -0.075], end=[3.675, 5.575], thickness=0.15),
        dict(id="w_bottom", start=[-0.075, 5.575], end=[3.675, 5.575], thickness=0.15),
        dict(id="w_left", start=[-0.075, -0.075], end=[-0.075, 5.575], thickness=0.15),
        dict(id="w_bath_h", start=[-0.075, 3.65], end=[1.55, 3.65], thickness=0.1),
        dict(id="w_bath_v", start=[1.55, 3.65], end=[1.55, 5.575], thickness=0.1),
    ],
    openings=[
        dict(id="win_1", type="window", wall_id="w_top", offset=0.875, width=2.0, height=1.3, sill_height=0.9),
        dict(id="door_entrance", type="hinged_door", wall_id="w_bottom", offset=1.825, width=0.9, height=2.05,
             hinge="start", swing_side="right", max_angle=90, is_entrance=True),
        dict(id="door_bath", type="hinged_door", wall_id="w_bath_v", offset=0.55, width=0.7, height=2.0,
             hinge="end", swing_side="left", max_angle=90, is_entrance=False),
    ],
    rooms=[
        dict(id="room_main", name="방", type="main",
             polygon=[[0, 0], [3.6, 0], [3.6, 5.5], [1.6, 5.5], [1.6, 3.6], [0, 3.6]]),
        dict(id="room_bath", name="화장실", type="bathroom", polygon=[[0, 3.7], [1.5, 3.7], [1.5, 5.5], [0, 5.5]]),
    ],
    furniture=[
        dict(id="sink", type="kitchen_sink", label="싱크대(옵션)", room_id="room_main", center=[3.3, 4.4], yaw=90,
             size=dict(w=1.5, d=0.6, h=0.87), mirrored=False, fixed=True, locked=True, clearances=[access(0.6)], source="manual"),
        dict(id="toilet", type="toilet", label="변기(옵션)", room_id="room_bath", center=[0.35, 5.1], yaw=270,
             size=dict(w=0.4, d=0.7, h=0.75), mirrored=False, fixed=True, locked=True, clearances=[], source="manual"),
        item("bed", "bed_super_single", [0.55, 1.0], 0, "room_main"),
        item("desk", "desk_chair", [3.3, 0.7], 90, "room_main"),
        item("wardrobe", "wardrobe_2door", [0.4, 3.3], 180, "room_main"),
    ],
    avatar=dict(height=1.62, body_radius=0.225),
    settings=dict(grid_snap=0.05, wall_snap=0.15, analysis_cell=0.025, warn_margin=0.1),
)


# 안방 문 앞의 침대, 거실로 밀려난 책상 등 일부러 문제를 넣어 둔 수리 시연용 배치
TWO_ROOM = dict(
    version="1.2",
    name="투룸 (어질러진 샘플)",
    scale=dict(m_per_px=None, source="manual", area_m2=36.0, reference=None),
    ceiling_height=dict(value=2.3, source="default"),
    walls=[
        dict(id="w_top", start=[-0.075, -0.075], end=[6.075, -0.075], thickness=0.15),
        dict(id="w_right", start=[6.075, -0.075], end=[6.075, 6.075], thickness=0.15),
        dict(id="w_bottom", start=[-0.075, 6.075], end=[6.075, 6.075], thickness=0.15),
        dict(id="w_left", start=[-0.075, -0.075], end=[-0.075, 6.075], thickness=0.15),
        dict(id="w_mid_h", start=[-0.075, 3.25], end=[6.075, 3.25], thickness=0.1),
        dict(id="w_mid_v", start=[3.25, -0.075], end=[3.25, 3.25], thickness=0.1),
        dict(id="w_bath", start=[4.35, 3.25], end=[4.35, 6.075], thickness=0.1),
    ],
    openings=[
        dict(id="win_master", type="window", wall_id="w_top", offset=0.775, width=1.8, height=1.3, sill_height=0.9),
        dict(id="win_small", type="window", wall_id="w_top", offset=4.175, width=1.2, height=1.2, sill_height=1.0),
        dict(id="win_living", type="window", wall_id="w_left", offset=3.875, width=1.4, height=1.3, sill_height=0.9),
        dict(id="door_entrance", type="hinged_door", wall_id="w_bottom", offset=0.375, width=0.9, height=2.05,
             hinge="start", swing_side="right", max_angle=90, is_entrance=True),
        dict(id="door_master", type="hinged_door", wall_id="w_mid_h", offset=2.375, width=0.8, height=2.0,
             hinge="end", swing_side="left", max_angle=90, is_entrance=False),
        dict(id="door_small", type="hinged_door", wall_id="w_mid_h", offset=3.475, width=0.8, height=2.0,
             hinge="start", swing_side="left", max_angle=90, is_entrance=False),
        dict(id="door_bath", type="hinged_door", wall_id="w_bath", offset=1.05, width=0.7, height=2.0,
             hinge="end", swing_side="left", max_angle=90, is_entrance=False),
    ],
    rooms=[
        dict(id="living", name="거실", type="living", polygon=[[0, 3.3], [4.3, 3.3], [4.3, 6.0], [0, 6.0]]),
        dict(id="master", name="안방", type="bedroom", polygon=[[0, 0], [3.2, 0], [3.2, 3.2], [0, 3.2]]),
        dict(id="small", name="작은방", type="bedroom", polygon=[[3.3, 0], [6.0, 0], [6.0, 3.2], [3.3, 3.2]]),
        dict(id="bath", name="화장실", type="bathroom", polygon=[[4.4, 3.3], [6.0, 3.3], [6.0, 6.0], [4.4, 6.0]]),
    ],
    furniture=[
        dict(id="sink", type="kitchen_sink", label="싱크대(옵션)", room_id="living", center=[3.3, 5.7], yaw=180,
             size=dict(w=1.8, d=0.6, h=0.87), mirrored=False, fixed=True, locked=True, clearances=[access(0.6)], source="manual"),
        dict(id="toilet", type="toilet", label="변기(옵션)", room_id="bath", center=[5.65, 5.5], yaw=90,
             size=dict(w=0.4, d=0.7, h=0.75), mirrored=False, fixed=True, locked=True, clearances=[], source="manual"),
        item("washer", "washer_drum", [5.7, 3.6], 90, "bath"),
        item("bed", "bed_super_single", [2.6, 1.55], 0, "master"),
        item("wardrobe", "wardrobe_2door", [0.3, 2.7], 270, "master"),
        item("desk", "desk_chair", [2.2, 3.6], 0, "small"),
        item("hanger", "hanger", [5.775, 1.0], 90, "small"),
        item("fridge", "fridge", [0.275, 3.6], 0, "living"),
    ],
    avatar=dict(height=1.62, body_radius=0.225),
    settings=dict(grid_snap=0.05, wall_snap=0.15, analysis_cell=0.025, warn_margin=0.1),
)


def dump(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    dump(HERE / "furniture_presets.json", PRESETS)
    dump(HERE / "samples" / "oneroom_6py.json", SAMPLE)
    dump(HERE / "samples" / "tworoom_messy.json", TWO_ROOM)
