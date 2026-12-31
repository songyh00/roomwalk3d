# RoomWalk 3D

A web app that turns a floor plan image into a walkable 3D room for testing furniture layouts.

RoomWalk 3D detects walls, doors, windows, and rooms in a floor plan, rebuilds them at real scale, and shows how much of the floor you can still walk on once the furniture is in.

**[Try the web demo](https://songyh00.github.io/roomwalk3d/)** · [Watch the video (98 sec)](https://songyh00.github.io/roomwalk3d/demo.mp4)

![RoomWalk 3D on a laptop, showing a furnished 3D room next to its floor plan](docs/images/hero.webp)

---

## Overview & Key Features

- **Floor Plan to 3D**: Upfload an image with its floor area or measured size. A segmentation model finds the structure, and a vectorizer converts it into walls, openings, and rooms in meters.
- **2D Correction**: Compare the result with the original image, set the real entrance, and fix recognition errors: exclude shared spaces, draw or remove walls, add missing rooms, and edit doors and windows, with undo.
- **Live Walkability Map**: See the reachable floor area, the narrowest passage, and door or furniture conflicts update as items move.
- **Layout Optimizer**: Fix a blocked layout by moving as few items as possible, or generate up to three full arrangements. It runs in the browser in a Web Worker. It scores free space, passage width, and a few fixed rules, not how people usually arrange furniture, so some suggestions may feel awkward to live with.
- **Three Views**: Arrange furniture from above, follow your character in third person, or look through its eyes in first person, with an adjustable height and a choice of human or wide-angle lens.

---

## Demo

### Floor Plan to 3D

![Uploading a floor plan, choosing the entrance, placing furniture, and applying a suggested layout](docs/images/demo-upload.webp)

### Editing, Layout & Walk-Through

<table align="center">
  <tr>
    <th>Correct the Structure</th>
    <th>Fix a Blocked Layout</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/demo-edit.webp" alt="Drawing a wall to split a room, adding a door, naming the room, and undoing a removed wall" width="440"></td>
    <td align="center"><img src="docs/images/demo-repair.webp" alt="Moving two items to reopen the path to the bedroom, compared with the original layout" width="440"></td>
  </tr>
  <tr>
    <th colspan="2">Walk Through in Third and First Person</th>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/images/demo-walk.webp" alt="Following the character from the entrance to the bedroom, then switching to first person and a wide-angle lens" width="720"></td>
  </tr>
</table>

In the layout demo, a desk blocks the way to the bedroom. Moving only two items raises the walkable area from 59% to 79%.

### Screens

| Review the Result | Correct the Structure | Third-Person View |
| --- | --- | --- |
| ![Generated 3D room with warnings and the 2D overlay](docs/images/result.webp) | ![Editing panel with a selected room next to the 3D view](docs/images/edit.webp) | ![Character seen from behind in a furnished studio](docs/images/third-person.webp) |

The web demo runs entirely in the browser and is best viewed on a desktop. It has no analysis server, so it opens a pre-analyzed plan (`도면 업로드` → `예시 도면 열기`) instead of your own; to upload your own plans, follow the [Quick Start](#quick-start).

The app interface is in Korean. The floor plan shown is from [CubiCasa5K](https://github.com/CubiCasa/CubiCasa5k) (CC BY-NC 4.0).

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** (`frontend`) | React, TypeScript, Vite, Three.js, React Three Fiber, Zustand, Web Workers |
| **Backend** (`backend`) | Python, FastAPI, OpenCV, Shapely |
| **Machine Learning** (`training`) | PyTorch, segmentation-models-pytorch (U-Net with a `MiT-B2` encoder) |
| **Shared Contract** (`shared`) | JSON Schema 2020-12 |
| **Testing** | Vitest, pytest |

---

## Project Structure

```text
roomwalk3d/
├── frontend/src/
│   ├── lib/                   # Geometry, walkability grid, rules, optimizer, floor plan API
│   ├── workers/               # Background analysis and layout search
│   ├── store/                 # App state
│   ├── scene3d/               # 3D scene, avatar, and furniture interaction
│   ├── ui/                    # HUD, upload dialog, 2D correction panel
│   └── test/
├── backend/
│   ├── app/                   # FastAPI endpoints and model loading
│   ├── floorplan/             # Inference, mask-to-scene vectorizer, validation
│   └── tests/
├── training/                  # Dataset conversion, training, and evaluation
├── shared/                    # Scene schema, furniture presets, and samples
├── docs/                      # Detailed guide (Korean), images, and demo video
└── README.md
```

---

## Experimental Results

Two models are compared. The **base** model is trained on CubiCasa5K (Finnish plans). The **fine-tuned** model continues from it on an even mix of CubiCasa5K and Korean plans from [AI Hub](https://www.aihub.or.kr/aihubdata/data/view.do?dataSetSn=71465).

### 1. Korean Floor Plans

Evaluated on 467 held-out AI Hub sheets: 234 homes with wall, door, and window labels, and 233 with room labels.

| Metric | Base | Fine-Tuned |
| --- | --- | --- |
| **Wall IoU** | 0.653 | **0.768** |
| **Door F1** | 0.538 | **0.681** |
| **Window F1** | 0.580 | **0.821** |
| **Room F1** (after vectorization) | 0.731 | **0.857** |
| **Plans with at least 85% of the room area recovered** | 40.8% | **73.8%** |
| **Balconies detected** | 36% | **90%** |

- **Partial Labels**: Most AI Hub sheets label either the structure or the rooms, not both. The loss only penalizes what each sheet's labels rule out, so both kinds train one model.
- **Leakage Control**: Many sheets are near-duplicates, including across the official training and validation sets. The 25,027 sheets were grouped into 2,196 distinct homes by image fingerprint, and the split was made by group.

### 2. CubiCasa5K

Evaluated on the test split (`n = 399`; 301 single-floor and 98 multi-floor plans).

| Metric | Base | Fine-Tuned |
| --- | --- | --- |
| **Wall IoU** | 0.801 | 0.794 |
| **Door IoU / F1** | 0.685 / 0.847 | 0.666 / 0.840 |
| **Window IoU / F1** | 0.778 / 0.821 | 0.758 / 0.813 |
| **Room IoU** | 0.907 | 0.867 |
| **Room F1** (after vectorization) | 0.900 | 0.892 |

Most of the room IoU drop is expected: the fine-tuned model treats balconies as rooms, while CubiCasa5K labels them as background. On the validation split, ignoring outdoor areas narrows the gap from 0.036 to 0.002.

### 3. Vectorization

Success means that the generated scene covers at least 85% of the rooms and walls in the *predicted* mask, so it measures the vectorizer rather than end-to-end accuracy. Room F1 compares the final rooms with the ground truth. Both versions use the base model on the CubiCasa5K test split.

| Plans | Success (Initial) | Success (Current) | Room F1 (Current) |
| --- | --- | --- | --- |
| **Single-floor** | 78.4% | **91.4%** | 0.906 |
| **Multi-floor** | 87.8% | **98.0%** | 0.882 |
| **All** | 80.7% | **93.0%** | 0.900 |

- **What Changed**: The vectorizer now keeps smaller rooms, restores short wall pieces, and ignores room pixels outside the walls.
- **Caveat**: Thresholds were tuned on the validation split, but the priorities came from analyzing the initial test failures, so the gain may be optimistic. Diagonal and curved walls are not supported. Doors remain the weakest class, and glass doors are sometimes read as windows.

---

## Quick Start

### 1. Run the App

Requires Node.js 22 or later. The samples, optimizer, and walk-through work without the backend.

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`.

### 2. Enable Floor Plan Upload

Trained weights are not published, so [train the model](#3-train-the-model) first. Install [PyTorch](https://pytorch.org/get-started/locally/) for your GPU or CPU, then run from the project root:

```bash
pip install -r backend/requirements.txt
python -m uvicorn backend.app.main:app --port 8000
```

The server uses the fine-tuned model (`training/runs/exp_b/best.pt`) when it exists and the base model (`training/runs/exp_a/best.pt`) otherwise. Without a trained model, leave the server off and open the pre-analyzed example from the upload dialog. To use a different checkpoint, set `ROOMWALK_CKPT` to its path.

### 3. Train the Model

This trains the base model on CubiCasa5K. An NVIDIA GPU is recommended.

```bash
pip install -r training/requirements.txt
kaggle datasets download -d davidofearth/cubicasa5k -p training/datasets/raw/cubicasa5k --unzip
python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k
python -m training.train --config training/configs/exp_a.yaml
python -m training.evaluate --ckpt training/runs/exp_a/best.pt
```

To fine-tune on Korean plans, request the dataset from [AI Hub](https://www.aihub.or.kr/aihubdata/data/view.do?dataSetSn=71465) and keep the ZIP files compressed:

```bash
python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k --outdoor
python -m training.prepare_aihub --raw <AI Hub download folder>
python -m training.train --config training/configs/exp_b.yaml
python -m training.evaluate_aihub --ckpt training/runs/exp_b/best.pt --split test
```

### Run Checks

```bash
python -m pytest backend/tests
cd frontend
npm test
npm run build
```

Tests that need the trained model or the original dataset are skipped when those files are missing. Controls, API details, and layout rules are in the [detailed guide](docs/guide.md) (Korean).

---

## Data & License

CubiCasa5K is distributed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). The models were trained on it from an ImageNet-pretrained [SegFormer](https://github.com/NVlabs/SegFormer) encoder, so weights you train this way are for non-commercial use only.

This project used the "건축 도면 데이터" (architectural drawing) dataset, built with support from the Ministry of Science and ICT and the National Information Society Agency (NIA) of Korea and provided through [AI Hub](https://www.aihub.or.kr). Neither the dataset nor any trained weights are included in this repository.
