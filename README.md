# RoomWalk 3D

A web app that turns a floor plan image into a walkable 3D room for testing furniture layouts.

RoomWalk 3D detects walls, doors, windows, and rooms in a floor plan, rebuilds them at real scale, and shows how much of the floor you can still walk on once the furniture is in.

![A two-room sample in 3D with the walkable area in green and the 2D plan on the right](docs/images/tworoom.webp)

---

## Overview & Key Features

- **Floor Plan to 3D**: Upload an image with its floor area or measured size. A segmentation model finds the structure, and a vectorizer converts it into walls, openings, and rooms in meters.
- **2D Correction**: Compare the result with the original image, review warnings, and click the real entrance to reset where walking paths start.
- **Live Walkability Map**: See the reachable floor area, the narrowest passage, and door or furniture conflicts update as items move.
- **Layout Optimizer**: Fix a blocked layout by moving as few items as possible, or generate up to three full arrangements. It runs in the browser in a Web Worker.
- **Walk-Through View**: Explore from above or in first person, with an adjustable avatar height and a choice of human or wide-angle lens.

---

## Demo

| Upload a Floor Plan | Review the Result | Set the Entrance |
| --- | --- | --- |
| ![Upload dialog with a floor plan and its area](docs/images/upload.webp) | ![Generated 3D room with warnings and the 2D overlay](docs/images/result.webp) | ![Walking path restarted from the selected entrance](docs/images/entrance.webp) |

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
├── docs/                      # Detailed guide (Korean) and images
└── README.md
```

---

## Experimental Results

Evaluated on the CubiCasa5K test split (`n = 399`; 301 single-floor and 98 multi-floor plans).

### 1. Segmentation

| Metric | Wall | Door | Window | Room |
| --- | --- | --- | --- | --- |
| **IoU** | 0.801 | 0.685 | 0.778 | 0.907 |
| **Object F1** | — | 0.847 | 0.821 | — |

### 2. Vectorization

Success means that the generated scene covers at least 85% of the rooms and walls in the *predicted* mask, so it measures the vectorizer rather than end-to-end accuracy. Room F1 compares the final rooms with the ground truth. Both versions use the same segmentation model.

| Plans | Success (Initial) | Success (Current) | Room F1 (Current) |
| --- | --- | --- | --- |
| **Single-floor** | 78.4% | **91.4%** | 0.906 |
| **Multi-floor** | 87.8% | **98.0%** | 0.882 |
| **All** | 80.7% | **93.0%** | 0.900 |

- **What Changed**: The vectorizer now keeps smaller rooms, restores short wall pieces, and ignores room pixels outside the walls.
- **Limitations**: Thresholds were tuned on the validation split, but the priorities came from analyzing the initial test failures, so the gain may be optimistic. Diagonal walls are not supported, and accuracy on Korean floor plans has not been measured.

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

Install [PyTorch](https://pytorch.org/get-started/locally/) for your GPU or CPU, then run from the project root. The second command downloads the [model weights](https://github.com/songyh00/roomwalk3d/releases/tag/v0.1.0) (110 MB):

```bash
pip install -r backend/requirements.txt
curl -L --create-dirs -o training/runs/exp_a/best.pt https://github.com/songyh00/roomwalk3d/releases/download/v0.1.0/best.pt
python -m uvicorn backend.app.main:app --port 8000
```

To use a different checkpoint, set `ROOMWALK_CKPT` to its path.

### 3. Train the Model (Optional)

```bash
kaggle datasets download -d davidofearth/cubicasa5k -p training/datasets/raw/cubicasa5k --unzip
python -m training.prepare_cubicasa --raw training/datasets/raw/cubicasa5k
python -m training.train --config training/configs/exp_a.yaml
python -m training.evaluate --ckpt training/runs/exp_a/best.pt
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

## License

CubiCasa5K is distributed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). The released weights were trained on it from an ImageNet-pretrained [SegFormer](https://github.com/NVlabs/SegFormer) encoder, and are provided for non-commercial use only.
