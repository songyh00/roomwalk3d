import io
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
import torch
from fastapi.testclient import TestClient
from PIL import Image

from backend.app import main, segmenter
from backend.floorplan import classes as C
from backend.floorplan.validate import validate_scene

ROOT = Path(__file__).resolve().parents[2]
PLAN = ROOT / "training/datasets/raw/cubicasa5k/colorful/12200/F1_original.png"  # 원룸 + 화장실
CKPT = next((p for c in segmenter.DEFAULT_CKPTS if (p := ROOT / c).exists()), ROOT / segmenter.DEFAULT_CKPTS[-1])
real = pytest.mark.skipif(not (PLAN.exists() and CKPT.exists()), reason="학습된 모델과 CubiCasa5K 원본이 필요하다")


def png(w=700, h=500, mode="RGB", color="white") -> bytes:
    buf = io.BytesIO()
    Image.new(mode, (w, h), color).save(buf, "PNG")
    return buf.getvalue()


def studio(shape, closed=True) -> np.ndarray:
    """방과 화장실. 그림 크기에 맞춰 그린다"""
    h, w = shape[:2]
    m = np.zeros((h, w), np.uint8)
    box = lambda x0, y0, x1, y1, c: m.__setitem__((slice(int(y0 * h), int(y1 * h)), slice(int(x0 * w), int(x1 * w))), c)
    box(.1, .1, .9, .9, C.WALL)
    box(.12, .12, .6, .88, C.ROOM)
    box(.62, .12, .88, .88, C.ROOM)
    box(.6, .4, .62, .6, C.DOOR)
    box(.1, .4, .12, .6, C.DOOR)
    if not closed:
        box(0, .9, 1, 1, C.ROOM)  # 집 밖을 방으로 잘못 칠했다
    return m


class Fake:
    device = "cpu"

    def __init__(self, closed=True):
        self.closed, self.seen = closed, None

    def predict(self, image):
        self.seen = image
        return studio(image.shape, self.closed)


@pytest.fixture
def client(monkeypatch, tmp_path):
    """모델 없이 API만 본다"""
    monkeypatch.setenv(segmenter.CKPT_ENV, str(tmp_path / "none.pt"))
    with TestClient(main.app) as c:
        yield c


def send(client, data, name="원룸.png", **form):
    return client.post("/api/floorplan", files={"file": (name, data, "image/png")}, data=form)


def optimize(scene: dict, mode: str) -> dict:
    """프론트엔드의 진짜 검사와 엔진을 통과시킨다"""
    node = shutil.which("node")
    if not node or not (ROOT / "frontend/node_modules/vite").is_dir():
        pytest.skip("Node.js와 frontend의 npm install이 필요하다")
    r = subprocess.run([node, str(ROOT / "backend/tests/optimize_scene.mjs")], input=json.dumps(dict(scene=scene, mode=mode)),
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert r.returncode == 0, r.stderr
    result = json.loads(r.stdout)
    assert result["errors"] == []
    return result["outcome"]


def furnish(scene: dict, *types: str) -> dict:
    """가장 큰 방 한가운데에 겹쳐 놓는다. 엔진이 모두 옮겨야 한다"""
    presets = {p["type"]: p for p in json.loads((ROOT / "shared/furniture_presets.json").read_text(encoding="utf-8"))}
    def area(r):
        x, y = np.array(r["polygon"]).T
        return abs(np.dot(x, np.roll(y, 1)) - np.dot(y, np.roll(x, 1))) / 2
    room = max(scene["rooms"], key=area)
    center = np.mean(room["polygon"], axis=0).round(3).tolist()
    items = [dict(id=f"f{i}", type=t, label=presets[t]["label"], room_id=room["id"], center=center, yaw=0, size=presets[t]["size"],
                  mirrored=False, fixed=False, locked=False, clearances=presets[t]["clearances"], source="user") for i, t in enumerate(types)]
    return {**scene, "furniture": items}


@real
def test_real_plan_to_scene_to_optimizer(monkeypatch):
    monkeypatch.delenv(segmenter.CKPT_ENV, raising=False)
    loads = []
    load = segmenter.load_checkpoint
    monkeypatch.setattr(segmenter, "load_checkpoint", lambda *a: loads.append(a) or load(*a))
    with TestClient(main.app) as client:
        want = "cuda" if torch.cuda.is_available() else "cpu"
        assert client.get("/api/health").json() == dict(status="ok", device=want)
        body = send(client, PLAN.read_bytes(), area_m2=26).json()
        again = send(client, PLAN.read_bytes(), area_m2=26).json()
    assert len(loads) == 1 and again == body
    scene = body["scene"]
    assert scene["version"] == "1.2" and validate_scene(scene) == []
    assert len(scene["rooms"]) == 2 and scene["scale"]["area_m2"] == 26
    assert body["report"]["room_coverage"] > 0.95 and all(isinstance(w, str) for w in body["warnings"]) and body["warnings"]

    furnished = furnish(scene, "bed_super_single", "desk_chair", "wardrobe_2door")
    assert validate_scene(furnished) == []
    result = optimize(furnished, "auto")
    assert result["status"] == "ok" and result["proposals"], result["reasons"]
    for p in result["proposals"]:
        assert p["metrics"]["blocked"] == 0 and validate_scene({**furnished, "furniture": p["furniture"]}) == []


@real
def test_cpu_gives_the_same_plan(monkeypatch):
    monkeypatch.delenv(segmenter.CKPT_ENV, raising=False)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with TestClient(main.app) as client:
        assert client.get("/api/health").json()["device"] == "cpu"
        r = send(client, PLAN.read_bytes(), area_m2=26)
    assert r.status_code == 200 and len(r.json()["scene"]["rooms"]) == 2


@real
def test_user_can_correct_the_entrance(monkeypatch):
    """이 도면은 발코니 문이 현관으로 잡힌다. 경고를 보고 사용자가 아래쪽 문을 찍으면 바뀌어야 한다"""
    monkeypatch.delenv(segmenter.CKPT_ENV, raising=False)
    def entrance_y(scene):
        door = next(o for o in scene["openings"] if o.get("is_entrance"))
        return next(w for w in scene["walls"] if w["id"] == door["wall_id"])["start"][1]
    with TestClient(main.app) as client:
        guess = send(client, PLAN.read_bytes(), area_m2=26).json()
        fixed = send(client, PLAN.read_bytes(), area_m2=26, entrance_x=225, entrance_y=675).json()
    assert any("현관" in w for w in guess["warnings"])
    assert entrance_y(fixed["scene"]) > 5 and validate_scene(fixed["scene"]) == []
    assert optimize(furnish(fixed["scene"], "bed_super_single", "desk_chair", "wardrobe_2door"), "auto")["status"] == "ok"


@real
@pytest.mark.skipif(not torch.cuda.is_available(), reason="GPU가 필요하다")
def test_out_of_gpu_memory_falls_back_to_cpu(monkeypatch):
    used, predict = [], segmenter.predict_mask
    def flaky(model, image):
        used.append(next(model.parameters()).device.type)
        if used[-1] == "cuda" and len(used) == 1:
            raise torch.cuda.OutOfMemoryError("시험")
        return predict(model, image)
    monkeypatch.setattr(segmenter, "predict_mask", flaky)
    s = segmenter.Segmenter(CKPT)
    assert s.predict(np.full((128, 128, 3), 255, np.uint8)).shape == (128, 128)
    assert used == ["cuda", "cpu"] and s.device == "cuda"


def test_scene_from_mask_reaches_optimizer(client):
    main.app.state.segmenter = Fake()
    body = send(client, png(), area_m2=30).json()
    assert body["scene"]["name"] == "원룸" and validate_scene(body["scene"]) == []
    assert optimize(furnish(body["scene"], "bed_single", "hanger"), "auto")["status"] == "ok"


def test_warnings_are_returned_outside_scene(client):
    main.app.state.segmenter = Fake(closed=False)
    body = send(client, png()).json()
    assert any("트인" in w for w in body["warnings"]) and body["report"]["outside_room"] > 0.05
    assert any("문 폭" in w for w in body["warnings"])  # 면적을 보내지 않았다
    assert "warnings" not in body["scene"]


def test_coordinates_refer_to_uploaded_image(client):
    main.app.state.segmenter = fake = Fake()
    # 2800px 그림을 1024px로 줄여 추론해도 축척과 좌표는 올린 그림 기준이어야 한다
    body = send(client, png(2800, 2000), ref_x1=336, ref_y1=500, ref_x2=1680, ref_y2=500, ref_length_m=4).json()
    assert max(fake.seen.shape) == main.LONG_SIDE
    scale = body["scene"]["scale"]
    assert scale["source"] == "reference" and scale["m_per_px"] == pytest.approx(4 / 1344)
    assert scale["reference"] == dict(start_px=[336, 500], end_px=[1680, 500], length_m=4)
    assert body["report"]["origin_px"] == pytest.approx([336, 240], abs=6) and body["report"]["image_size"] == [2800, 2000]
    assert validate_scene(body["scene"]) == []


def test_transparent_background_becomes_white(client):
    main.app.state.segmenter = fake = Fake()
    assert send(client, png(mode="RGBA", color=(0, 0, 0, 0))).status_code == 200
    assert (fake.seen == 255).all()


@pytest.mark.parametrize("data,form,status", [
    (b"not an image", {}, 415),
    (png(40, 40), {}, 422),
    (png(), dict(area_m2=-1), 422),
    (png(), dict(area_m2="nan"), 422),
    (png(), dict(ref_length_m=3), 422),
    (png(), dict(entrance_x=3), 422),
])
def test_bad_requests(client, data, form, status):
    main.app.state.segmenter = Fake()
    assert send(client, data, **form).status_code == status


def test_too_large(client, monkeypatch):
    main.app.state.segmenter = Fake()
    monkeypatch.setattr(main, "MAX_BYTES", 100)
    assert send(client, png()).status_code == 413
    monkeypatch.setattr(main, "MAX_BYTES", 10**6)
    monkeypatch.setattr(main, "MAX_PIXELS", 1000)
    assert send(client, png()).status_code == 413


def test_unreadable_plan_is_explained(client):
    main.app.state.segmenter = type("Blank", (), dict(device="cpu", predict=lambda self, i: np.zeros(i.shape[:2], np.uint8)))()
    r = send(client, png())
    assert r.status_code == 422 and "도면" in r.json()["detail"]


def test_missing_or_broken_checkpoint(client, tmp_path):
    assert client.get("/api/health").json() == dict(status="model_unavailable", device=None)
    r = send(client, png())
    assert r.status_code == 503 and str(tmp_path) not in r.text  # 서버 경로를 내보내지 않는다
    (tmp_path / "none.pt").write_bytes(b"broken")
    assert send(client, png()).status_code == 503


def test_checkpoint_path(monkeypatch, tmp_path):
    monkeypatch.delenv(segmenter.CKPT_ENV, raising=False)
    assert segmenter.checkpoint_path() == CKPT
    monkeypatch.setenv(segmenter.CKPT_ENV, "models/a.pt")
    assert segmenter.checkpoint_path() == ROOT / "models/a.pt"
    monkeypatch.setenv(segmenter.CKPT_ENV, str(tmp_path / "b.pt"))
    assert segmenter.checkpoint_path() == tmp_path / "b.pt"


def test_default_checkpoint_falls_back_to_public_weights(monkeypatch, tmp_path):
    """새 모델이 있으면 그것을, 공개 가중치만 받은 사람은 공개 가중치를 쓴다"""
    monkeypatch.delenv(segmenter.CKPT_ENV, raising=False)
    monkeypatch.setattr(segmenter, "ROOT", tmp_path)
    best, public = (tmp_path / c for c in segmenter.DEFAULT_CKPTS)
    assert segmenter.checkpoint_path() == public
    for p in (public, best):
        p.parent.mkdir(parents=True)
        p.touch()
        assert segmenter.checkpoint_path() == p
