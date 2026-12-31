# RoomWalk 3D 상세 문서

소개와 실행 요약은 [README](../README.md)에 있다.

평면도로 만든 자취방에 가구를 놓아 보고, 걸어 다닐 수 있는지와 문·의자 간섭을 확인하는 시뮬레이터.

## 실행

Node.js 22 이상이 필요하다.

```bash
cd frontend
npm install
npm run dev      # http://localhost:5173
npm test         # 기하·동선·스냅·스키마 테스트
npm run build    # 배포용 정적 파일(dist/)
```

도면 업로드를 쓰려면 다른 터미널에서 분석 서버도 켠다([평면도 인식 API](#평면도-인식-api)). 샘플, 배치, 걷기는 서버 없이 동작한다.

웹 데모는 `npm run build`로 만든 `frontend/dist`를 `gh-pages` 브랜치에 올린 것이다. 자동으로 갱신되지 않으므로 화면을 고치면 다시 올린다.

## 도면 업로드와 2D 보정

1. '도면 업로드'를 누르거나 그림을 창에 끌어다 놓는다.
2. 전용면적(㎡·평)이나 실측 가로·세로(m)를 넣는다. 비워 두면 문 폭으로 크기를 추정한다. 실측은 인식된 방 전체의 안쪽 폭·높이 기준이다.
3. 결과가 3D로 열리고 오른쪽에 2D 보정 패널이 뜬다. 확인할 점이 있으면 노란 상자에 나온다.
4. 실제 현관인 문을 누르면 동선 시작점이 바뀐다. 서버를 다시 부르지 않으며 놓아 둔 가구는 그대로다.

5. 잘못 인식한 곳은 '구조 수정' 탭에서 고친다. 모두 브라우저에서 계산하므로 서버가 없어도 된다.

| 고칠 것 | 방법 |
|---|---|
| 엘리베이터홀 같은 공용 공간 | 방을 눌러 '우리 집이 아님'. 그 공간에만 닿은 벽도 지우고, 남은 방이 입력한 전용면적과 맞도록 크기를 다시 계산한다 |
| 방 이름·종류 | 방을 눌러 고친다 |
| 빠진 방 | '방 추가' 후 벽으로 막힌 빈 곳을 누른다. 열려 있으면 벽을 먼저 그린다 |
| 없는 벽을 만든 경우 | 벽을 눌러 지운다. 누른 구간만 지워지고 양쪽 방은 합쳐진다. 바깥벽은 지울 수 없다 |
| 빠진 벽 | '벽 그리기'로 드래그. 수평·수직으로 펴지고 가까운 벽에 붙는다 |
| 문·창 | 눌러서 종류, 위치, 폭, 여는 쪽, 경첩을 바꾸거나 지운다. '문 추가', '창 추가'로 벽에 넣는다 |

'되돌리기'나 Ctrl+Z로 50번까지 되돌린다. 집 밖이 된 가구는 빠진다.

## 조작

| 입력 | 동작 |
|---|---|
| 1~7 또는 핫바 | 가구 블록 들기 |
| 클릭 | 놓기 / 선택(조감도) / 집기(3인칭·1인칭) |
| 가구 드래그 | 옮기기(조감도) |
| R / F / X | 90도 회전 / 좌우 반전 / 삭제 |
| Esc | 취소, 추천안 닫기 |
| Ctrl+Z | 추천안 적용이나 구조 수정 되돌리기 |
| WASD 또는 방향키, Shift | 이동, 달리기. 걷는 쪽으로 몸이 돌고, 3인칭·1인칭은 카메라도 따라 돈다 |
| V / L | 조감도 → 3인칭 → 1인칭 / 1인칭 65도·95도 화각 |
| G / H | 격자 5·10cm / 히트맵 |

## 폴더

```text
shared/                  프론트와 백엔드가 함께 쓰는 계약
  scene.schema.json        Scene v1.2 (JSON Schema 2020-12)
  furniture_presets.json   가구 7종 + 클리어런스
  samples/oneroom_6py.json    6평 원룸
  samples/tworoom_messy.json  수리 시연용 투룸
  samples/plan_example.*      미리 인식해 둔 예시 도면(API 응답과 그림). 서버가 없을 때 업로드 창에서 연다
  build_samples.py         프리셋과 샘플을 생성
frontend/src/
  lib/        순수 계산: geometry, grid, rules, plan(도면 API·현관 변경), edit(벽·문·방 수정), analysis, optimizer, snap, movement, validate
  workers/    analysis.worker.ts(실시간 히트맵), optimizer.worker.ts(배치 탐색)
  store/      Zustand 상태, Worker 연결
  scene3d/    Three.js 화면과 마우스 조작
  ui/         HUD, 키보드, PlanUpload(도면 업로드), PlanPanel(2D 보정)
backend/floorplan/  vectorize(마스크→Scene), infer(그림→Scene), validate, synthetic(시험용 도면)
backend/app/        FastAPI: main(평면도 업로드 → Scene), segmenter(모델 캐시)
training/           prepare_cubicasa, train, evaluate, make_synthetic, prepare_aihub, evaluate_aihub, configs/
demo/         발표용 캐시 JSON, 백업 영상
```

## 좌표 규칙

- 단위 m, 원점은 실내 좌상단, x는 오른쪽, y는 아래쪽. Three.js에서는 `(x, y) -> (x, 0, z=y)`.
- `yaw`는 위에서 봤을 때 시계 방향. 0이면 가구 앞면이 +y를 향한다.
- `walls`는 중심선 + 두께, `rooms.polygon`은 벽 안쪽 면 기준.
- `swing_side`는 벽의 start에서 end를 바라볼 때의 왼쪽/오른쪽.

## 방 지정·고정·치수

- `room_id`: 지정한 방. 엔진은 이 방의 폴리곤 안쪽 벽면에서만 자리를 찾는다. 방 밖에 있으면 '불가'.
- 새 가구나 다른 방으로 옮긴 가구는 놓은 방으로 지정이 바뀐다. 같은 방 안에서 옮기면 지정은 유지된다.
- `fixed`: 기존 옵션, 아무도 못 옮김. `locked`: 자동 배치만 못 옮김(세탁기 기본값).
- 치수는 cm로 입력하고 m로 저장한다. 벽에 붙은 면은 유지되며, 겹쳐도 적용하고 '불가'로 표시한다.
- v1.1 파일은 열 때 자동으로 v1.2가 된다.

## 최적화 엔진 (`lib/optimizer.ts`)

1. 가구마다 지정된 방의 벽면 후보(10cm 간격)를 만들고 벽·문·생활 규칙으로 거른다.
2. 후보 쌍의 양립 여부를 표로 만든다.
3. 5cm 격자로 탐색한다. 수리는 1개, 2개 이동을 전수 확인하고 안 되면 SA. 자동 배치는 처음부터 SA.
4. 2.5cm 동선 검사와 `analyze()`를 통과한 안만 최대 3개 고른다.

점수 = 이동 가능 면적 + 6×방별 개방 반경 합 + 4×통로 폭 - 감점. 가중치는 `W`, 생활 규칙은 `rules.ts`의 `RULES`에 있다.

`minimal: true`는 **벽면 후보 안에서** 더 적은 이동이 없었다는 뜻이다. 방 한가운데처럼 후보가 아닌 자리는 보지 않는다.

## 판정 규칙

- 이동 가능 면적: 가구·벽을 22.5cm 팽창 → 현관에서 연결된 영역만 유지 → 같은 반경으로 재팽창. 분모는 `scale.area_m2`.
- 격자는 2.5cm이고 좁은 쪽으로 판정한다. 폭 45~47.5cm 통로는 막힌 것으로 나올 수 있다.
- 문·의자 간섭은 격자가 아니라 다각형 연산으로 계산한다.
- 불가 = 필수 공간 침범, 주의 = 여유 10cm 미만 또는 권장 공간 침범.
- 몸체가 겹치면 놓을 수 없고, 문 간섭은 놓을 수 있되 빨간색으로 경고한다.
- 실내 문은 열 수 있다고 보고 동선을 계산한다. 벽 밀착은 수평·수직 벽만 지원한다.

## 평면도 인식 (Python)

모든 명령은 프로젝트 루트에서 실행한다. torch는 GPU에 맞게 먼저 설치한다.

```bash
pip install -r training/requirements.txt
python -m pytest backend/tests

# 0) 데이터 없이 코드 점검
python -m training.make_synthetic --n 200
python -m training.train --config training/configs/exp_a.yaml --set name=smoke data=training/datasets/synthetic --steps 100

# 1) 데이터
kaggle datasets download -d davidofearth/cubicasa5k -p training/datasets/raw/cubicasa5k --unzip
python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k   # preview 폴더를 눈으로 확인

# 2) 정답 마스크만으로 벡터화 상한 측정
python -m training.evaluate --gt --limit 100

# 3) 실험 A
python -m training.train --config training/configs/exp_a.yaml --find-batch
python -m training.train --config training/configs/exp_a.yaml
python -m training.evaluate --ckpt training/runs/exp_a/best.pt   # 전체·단일 층·다층 점수, 방 F1

# 4) 실험 B: 한국 도면을 섞어 추가 학습. AI Hub 건축 도면 데이터(71465)를 받아 압축을 풀지 않고 쓴다(풀면 약 750GB)
python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k --outdoor   # 야외 자리. 학습에서 뺀다
python -m training.prepare_aihub --raw "239.건축 도면 데이터"
python -m training.train --config training/configs/exp_b.yaml
python -m training.evaluate_aihub --ckpt training/runs/exp_b/best.pt --split test

# 5) 그림 한 장 → Scene JSON (웹 화면의 '열기'로 불러온다)
python -m backend.floorplan.infer plan.png --ckpt training/runs/exp_a/best.pt --area 19.8 --out scene.json --overlay overlay.png
```

## 평면도 인식 API

```bash
pip install -r backend/requirements.txt
python -m uvicorn backend.app.main:app --port 8000   # 프로젝트 루트에서. 문서: http://localhost:8000/docs
curl -F "file=@plan.png" -F area_m2=19.8 http://localhost:8000/api/floorplan
```

- `POST /api/floorplan`: `file`(PNG·JPG·WEBP·BMP, 20MB까지), 선택 `area_m2`, 실측 치수 `ref_x1 ref_y1 ref_x2 ref_y2 ref_length_m`, 현관 `entrance_x entrance_y`. 좌표는 올린 그림의 픽셀.
- 응답: `{"scene": Scene v1.2, "warnings": ["사용자에게 보여 줄 문장", ...], "report": {...}}`. 스키마가 다른 키를 허용하지 않으므로 경고는 `scene` 밖에 있다. `scene`만 `loadScene()`에 넘긴다.
- 오류: 413 너무 큼, 415 그림 아님, 422 입력 오류나 방을 찾지 못함, 503 모델 없음. 이유는 `detail`에 있다.
- `GET /api/health`: 모델 준비 여부와 `cuda`/`cpu`.
- `ROOMWALK_CKPT`: 체크포인트 경로. 기본값은 `training/runs/exp_b/best.pt`, 없으면 `training/runs/exp_a/best.pt`. 가중치는 공개하지 않으므로 직접 학습해야 한다. 상대 경로는 프로젝트 루트 기준.
- 모델은 서버를 켤 때 한 번 올린다. GPU가 없거나 메모리가 부족하면 CPU로 돌린다.
- 가구 최적화는 서버가 아니라 브라우저(`lib/optimizer.ts`)가 한다. `backend/tests/test_api.py`가 API 결과를 그 엔진에 넣어 확인한다(`frontend`에서 `npm install` 필요).

벡터화의 한계: 수평·수직 벽만 지원한다. 문이 열리는 방향, 방 이름, 창 높이는 추정값이다. 가구와 설비는 만들지 않는다.
CubiCasa5K는 CC BY-NC 4.0(비상업)이며, 학습된 가중치도 같은 조건으로 다룬다.
AI Hub 데이터는 한국지능정보사회진흥원(NIA)의 사업 결과다. 데이터와 학습한 가중치는 저장소에 넣지 않는다.
