"""평면도 그림 -> Scene JSON v1.2 API

    python -m uvicorn backend.app.main:app --port 8000

프론트엔드 개발 서버(vite)는 /api를 이 서버로 넘긴다. 가구 최적화는 브라우저(lib/optimizer.ts)가 한다.
"""
from __future__ import annotations

import io
import logging
import warnings
from contextlib import asynccontextmanager
from pathlib import PurePath
from typing import Annotated

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from PIL import Image, ImageOps

from backend.floorplan.vectorize import vectorize

from .segmenter import ModelUnavailable, Segmenter, checkpoint_path

MAX_BYTES = 20 * 1024 * 1024
MAX_PIXELS = 80_000_000
MIN_SIDE = 64
LONG_SIDE = 1024  # 모델과 벡터화를 이 크기에서 학습하고 검증했다
FORMATS = ("PNG", "JPEG", "WEBP", "BMP")
log = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.segmenter = Segmenter(checkpoint_path())
    try:
        app.state.segmenter.load()
    except ModelUnavailable as e:  # 서버는 켜 두고, 파일이 생기면 다음 요청에서 다시 시도한다
        log.error("%s", e)
    yield


app = FastAPI(title="RoomWalk 3D", lifespan=lifespan)


def decode(data: bytes) -> np.ndarray:
    """BGR 그림. 휴대폰 사진의 회전 정보를 적용하고, 투명한 배경은 흰색으로 채운다."""
    if len(data) > MAX_BYTES:
        raise HTTPException(413, f"파일이 너무 큽니다({MAX_BYTES // 1024 // 1024}MB까지)")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)  # 크기는 아래에서 직접 확인한다
            img = Image.open(io.BytesIO(data), formats=FORMATS)
        if img.width * img.height > MAX_PIXELS:
            raise HTTPException(413, f"그림이 너무 큽니다({MAX_PIXELS // 1_000_000}백만 화소까지)")
        img = ImageOps.exif_transpose(img)
        if img.has_transparency_data:
            img = img.convert("RGBA")
            img = Image.alpha_composite(Image.new("RGBA", img.size, "white"), img)
        rgb = np.asarray(img.convert("RGB"))
    except HTTPException:
        raise
    except Exception as e:  # PIL은 깨진 파일에 OSError, SyntaxError, ValueError 등을 던진다
        raise HTTPException(415, "그림을 읽을 수 없습니다. PNG, JPG, WEBP, BMP 파일을 올려 주세요") from e
    if min(rgb.shape[:2]) < MIN_SIDE:
        raise HTTPException(422, f"그림이 너무 작습니다(짧은 변 {MIN_SIDE}px 이상)")
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


Px = Annotated[float | None, Form(ge=0, allow_inf_nan=False)]


@app.get("/api/health")
def health(request: Request) -> dict:
    s: Segmenter = request.app.state.segmenter
    return dict(status="ok" if s.device else "model_unavailable", device=s.device)


@app.post("/api/floorplan")
def parse_floorplan(
    request: Request,
    file: Annotated[UploadFile, File(description="평면도 그림")],
    area_m2: Annotated[float | None, Form(gt=0, le=1000, description="전용면적")] = None,
    ref_x1: Px = None, ref_y1: Px = None, ref_x2: Px = None, ref_y2: Px = None,
    ref_length_m: Annotated[float | None, Form(gt=0, le=100, description="두 점 사이의 실제 길이. 면적보다 우선한다")] = None,
    entrance_x: Px = None, entrance_y: Px = None,
) -> dict:
    """좌표는 모두 올린 그림(회전 정보를 적용한 뒤)의 픽셀이다.

    scene은 스키마 v1.2 그대로다. 경고는 스키마에 없는 값이라 scene 밖에 따로 준다.
    """
    ref = (ref_x1, ref_y1, ref_x2, ref_y2, ref_length_m)
    if any(v is not None for v in ref) and None in ref:
        raise HTTPException(422, "실측 치수는 두 점의 좌표와 길이를 모두 보내야 합니다")
    if (entrance_x is None) != (entrance_y is None):
        raise HTTPException(422, "현관 위치는 x와 y를 모두 보내야 합니다")

    image = decode(file.file.read(MAX_BYTES + 1))
    h, w = image.shape[:2]
    s = min(1.0, LONG_SIDE / max(h, w))
    if s < 1:
        image = cv2.resize(image, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)
    try:
        mask = request.app.state.segmenter.predict(image)
    except ModelUnavailable as e:
        log.error("%s", e)
        raise HTTPException(503, "평면도 인식 모델이 준비되지 않았습니다") from e
    try:
        scene, rep = vectorize(
            mask,
            area_m2=area_m2,
            reference=((ref[0] * s, ref[1] * s), (ref[2] * s, ref[3] * s), ref[4]) if ref_length_m else None,
            entrance_px=(entrance_x * s, entrance_y * s) if entrance_x is not None else None,
            name=PurePath(file.filename or "").stem[:80] or "평면도",
        )
    except ValueError as e:  # 닫힌 방이 없음 등. 사용자가 직접 그려야 한다
        raise HTTPException(422, str(e)) from e

    # 줄인 그림의 픽셀을 올린 그림의 픽셀로 되돌린다
    scene["scale"]["m_per_px"] *= s
    if ref_length_m:
        scene["scale"]["reference"].update(start_px=[ref_x1, ref_y1], end_px=[ref_x2, ref_y2])
    return dict(
        scene=scene,
        warnings=rep.warnings,
        report=dict(
            origin_px=[v / s for v in rep.origin_px],  # scene 좌표 (0, 0)의 위치. 원본 위에 겹쳐 그릴 때 쓴다
            image_size=[w, h],
            room_coverage=round(rep.room_coverage, 3),
            wall_coverage=round(rep.wall_coverage, 3),
            broken_room=round(rep.broken_room, 3),
            outside_room=round(rep.outside_room, 3),
        ),
    )
