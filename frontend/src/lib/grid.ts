import { bounds, entrancePoint, furniturePoly, pointInPoly, solidWallPolys, wallSegmentPoly } from "./geometry";
import { CELL, type Furniture, type OpenCircle, type Scene, type Vec2 } from "./types";

const PAD = 0.1, INF = 1e12;
const WIDTH_CAP = 1.2; // 이보다 넓은 통로는 구분하지 않는다
const APPROACH = 0.6; // 통로 폭은 가구 앞 60cm까지만 잰다(가구에 다가갈수록 당연히 좁아지므로)
const NEAR = 0.1; // 몸이 가구에서 이 거리 안까지 가면 '도달'

/** 정확한 유클리드 거리 변환(Felzenszwalb). seed까지의 거리 제곱(칸 단위). */
export class DistanceTransform {
  private f: Float64Array; private v: Int32Array; private z: Float64Array;
  constructor(private cols: number, private rows: number) {
    const n = Math.max(cols, rows);
    this.f = new Float64Array(n); this.v = new Int32Array(n); this.z = new Float64Array(n + 1);
  }
  run(seed: Uint8Array, D: Float64Array<ArrayBuffer> = new Float64Array(seed.length)): Float64Array<ArrayBuffer> {
    for (let i = 0; i < D.length; i++) D[i] = seed[i] ? 0 : INF;
    for (let c = 0; c < this.cols; c++) this.pass(D, c, this.cols, this.rows);
    for (let r = 0; r < this.rows; r++) this.pass(D, r * this.cols, 1, this.cols);
    return D;
  }
  private pass(D: Float64Array, start: number, stride: number, count: number) {
    const { f, v, z } = this;
    for (let q = 0; q < count; q++) f[q] = D[start + q * stride];
    let k = 0;
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
    for (let q = 1; q < count; q++) {
      const g = f[q] + q * q;
      let s = (g - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]));
      while (s <= z[k]) { k--; s = (g - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k])); }
      v[++k] = q; z[k] = s; z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < count; q++) {
      while (z[k + 1] < q) k++;
      const d = q - v[k];
      D[start + q * stride] = d * d + f[v[k]];
    }
  }
}

export interface GridEval {
  entranceBlocked: boolean;
  lostRooms: string[];
  /** 걸어서 갈 수 없는 가구의 인덱스 */
  unreachable: number[];
  isolated: number;
  /** full이면 재팽창한 실제 면적, 아니면 몸 중심이 설 수 있는 면적(탐색용 근사) */
  area: number;
  open: OpenCircle[];
  widths: number[];
  cells: Uint8Array | null;
}

/** 벽은 생성할 때 한 번만 격자로 만들고, 가구 배치만 바꿔 가며 반복 평가한다. */
export class GridEvaluator {
  readonly cols: number; readonly rows: number; readonly origin: Vec2;
  private free0: Uint8Array; private roomOf: Int16Array; private roomIds: string[];
  private entry: Vec2; private radius: number;
  private obstacle: Uint8Array; private D: Float64Array<ArrayBuffer>; private dt: DistanceTransform;
  private key: Int32Array; private next: Int32Array; private head: Int32Array;

  constructor(scene: Scene, readonly cell: number) {
    const b = bounds(scene);
    // 원점을 cell의 배수에 맞춰야 벽 면과 칸 경계가 일치한다
    this.origin = [Math.floor((b.minX - PAD) / cell + 1e-6) * cell, Math.floor((b.minY - PAD) / cell + 1e-6) * cell];
    this.cols = Math.ceil((b.maxX + PAD - this.origin[0]) / cell - 1e-6);
    this.rows = Math.ceil((b.maxY + PAD - this.origin[1]) / cell - 1e-6);
    const N = this.cols * this.rows;
    this.free0 = new Uint8Array(N); this.roomOf = new Int16Array(N).fill(-1);
    this.roomIds = scene.rooms.map((r) => r.id);
    this.radius = scene.avatar.body_radius; this.entry = entrancePoint(scene);
    scene.rooms.forEach((room, k) => this.eachCell(room.polygon, (i) => { this.free0[i] = 1; this.roomOf[i] = k; }));
    for (const o of scene.openings) {
      if (o.type === "window" || o.is_entrance) continue;
      const w = scene.walls.find((w) => w.id === o.wall_id);
      if (w) this.eachCell(wallSegmentPoly(w, o.offset, o.offset + o.width), (i) => { this.free0[i] = 1; });
    }
    for (const s of solidWallPolys(scene)) this.eachCell(s.poly, (i) => { this.free0[i] = 0; });
    // 가장자리는 항상 막아 이웃 칸을 볼 때 범위 검사를 생략한다
    for (let i = 0; i < N; i++) if (i % this.cols === 0 || i % this.cols === this.cols - 1 || i < this.cols || i >= N - this.cols) this.free0[i] = 0;
    this.obstacle = new Uint8Array(N); this.D = new Float64Array(N); this.dt = new DistanceTransform(this.cols, this.rows);
    this.key = new Int32Array(N); this.next = new Int32Array(N);
    this.head = new Int32Array(Math.ceil((WIDTH_CAP / 2 / cell + 0.5) ** 2) + 1);
  }

  private range(poly: Vec2[], grow = 0) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of poly) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const { cell, origin, cols, rows } = this, e = 1e-6;
    return {
      c0: Math.max(0, Math.ceil((x0 - grow - origin[0]) / cell - 0.5 - e)), c1: Math.min(cols - 1, Math.floor((x1 + grow - origin[0]) / cell - 0.5 + e)),
      r0: Math.max(0, Math.ceil((y0 - grow - origin[1]) / cell - 0.5 - e)), r1: Math.min(rows - 1, Math.floor((y1 + grow - origin[1]) / cell - 0.5 + e)),
    };
  }
  /** 다각형 안에 중심이 있는 칸을 방문한다 */
  private eachCell(poly: Vec2[], visit: (i: number) => void, boxOnly = false) {
    const { c0, c1, r0, r1 } = this.range(poly);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++)
      if (boxOnly || pointInPoly(this.point(r * this.cols + c), poly)) visit(r * this.cols + c);
  }
  private point(i: number): Vec2 {
    return [this.origin[0] + ((i % this.cols) + 0.5) * this.cell, this.origin[1] + (Math.floor(i / this.cols) + 0.5) * this.cell];
  }

  evaluate(furniture: Furniture[], full = false): GridEval {
    const { cols, cell, obstacle, D, key, next, head, roomOf, free0 } = this, N = free0.length;
    for (let i = 0; i < N; i++) obstacle[i] = 1 - free0[i];
    const polys = furniture.map((f) => furniturePoly(f));
    furniture.forEach((f, k) => this.eachCell(polys[k], (i) => { obstacle[i] = 1; }, f.yaw % 90 === 0));
    this.dt.run(obstacle, D);

    // 거리는 칸 중심 사이 값이라 장애물 표면까지는 반 칸 짧다. 안전한 쪽(좁게)으로 판정한다.
    const need = (this.radius / cell + 0.5 - 1e-6) ** 2;
    let seed = -1, best = 0.45 ** 2;
    const reachCells = Math.ceil(0.45 / cell);
    const ec = Math.floor((this.entry[0] - this.origin[0]) / cell), er = Math.floor((this.entry[1] - this.origin[1]) / cell);
    for (let r = Math.max(0, er - reachCells); r <= Math.min(this.rows - 1, er + reachCells); r++)
      for (let c = Math.max(0, ec - reachCells); c <= Math.min(cols - 1, ec + reachCells); c++) {
        const i = r * cols + c;
        if (D[i] < need) continue;
        const p = this.point(i), d = (p[0] - this.entry[0]) ** 2 + (p[1] - this.entry[1]) ** 2;
        if (d < best) { best = d; seed = i; }
      }

    // 넓은 길부터 퍼져 나간다. key[i] = 현관에서 i까지 '가장 넓은 길'의 최소 여유(거리 제곱). 0이면 못 간다.
    key.fill(0); head.fill(-1);
    const cap = head.length - 1;
    let standing = 0, visited = 0;
    if (seed >= 0) {
      key[seed] = cap; next[seed] = -1; head[cap] = seed;
      for (let level = cap; level > 0; ) {
        const i = head[level];
        if (i < 0) { level--; continue; }
        head[level] = next[i]; visited++;
        for (let n = 0; n < 4; n++) {
          const j = n === 0 ? i - 1 : n === 1 ? i + 1 : n === 2 ? i - cols : i + cols;
          if (key[j] || D[j] < need) continue;
          const p0 = this.origin[0] + ((j % cols) + 0.5) * cell - this.entry[0], p1 = this.origin[1] + (Math.floor(j / cols) + 0.5) * cell - this.entry[1];
          const k = p0 * p0 + p1 * p1 < APPROACH * APPROACH ? level : Math.min(level, Math.floor(D[j]));
          key[j] = k; next[j] = head[k]; head[k] = j;
        }
      }
    }
    const top = this.roomIds.map(() => 0), at = this.roomIds.map(() => -1);
    for (let i = 0; i < N; i++) {
      if (D[i] >= need) standing++;
      const r = roomOf[i];
      if (key[i] && r >= 0 && D[i] > top[r]) { top[r] = D[i]; at[r] = i; }
    }
    const width = (d2: number) => Math.min(WIDTH_CAP, 2 * (Math.sqrt(d2) - 0.5) * cell);

    const unreachable: number[] = [], widths: number[] = [];
    furniture.forEach((f, k) => {
      const cc = Math.floor((f.center[0] - this.origin[0]) / cell), cr = Math.floor((f.center[1] - this.origin[1]) / cell);
      const room = roomOf[cr * cols + cc] ?? -1;
      const near = this.range(polys[k], this.radius + NEAR + cell / 2), wide = this.range(polys[k], APPROACH);
      let reached = false, k2 = 0;
      for (let r = wide.r0; r <= wide.r1; r++) for (let c = wide.c0; c <= wide.c1; c++) {
        const i = r * cols + c;
        if (!key[i] || roomOf[i] !== room) continue;
        if (key[i] > k2) k2 = key[i];
        if (r >= near.r0 && r <= near.r1 && c >= near.c0 && c <= near.c1) reached = true;
      }
      if (!reached) unreachable.push(k);
      widths.push(reached ? width(k2) : 0);
    });

    let area = visited * cell * cell, isolated = (standing - visited) * cell * cell, cells: Uint8Array | null = null;
    if (full) {
      const grow = (this.radius / cell + 0.5) ** 2, a = new Uint8Array(N), b = new Uint8Array(N);
      for (let i = 0; i < N; i++) { a[i] = key[i] ? 1 : 0; b[i] = !key[i] && D[i] >= need ? 1 : 0; }
      const dA = this.dt.run(a), dB = this.dt.run(b);
      cells = new Uint8Array(N);
      let na = 0, nb = 0;
      for (let i = 0; i < N; i++) {
        if (obstacle[i]) continue;
        if (dA[i] <= grow) { cells[i] = CELL.reachable; na++; }
        else if (dB[i] <= grow) { cells[i] = CELL.isolated; nb++; }
        else cells[i] = CELL.narrow;
      }
      area = na * cell * cell; isolated = nb * cell * cell;
    }
    return {
      entranceBlocked: seed < 0, lostRooms: this.roomIds.filter((_, r) => at[r] < 0), unreachable, isolated, area, widths, cells,
      open: this.roomIds.flatMap((room_id, r) => (at[r] < 0 ? [] : [{ room_id, radius: (Math.sqrt(top[r]) - 0.5) * cell, center: this.point(at[r]) }])),
    };
  }
}

export const ISOLATED_LIMIT = 0.25; // m². 이보다 넓은 공간이 끊기면 '동선 막힘'으로 본다

let cached: { key: string; grid: GridEvaluator } | null = null;
/** 벽이 그대로면 격자를 재사용한다(가구를 끌 때마다 새로 만들지 않도록) */
export function gridFor(scene: Scene, cell = scene.settings.analysis_cell): GridEvaluator {
  const key = JSON.stringify([scene.walls, scene.openings, scene.rooms, scene.avatar.body_radius, cell]);
  if (cached?.key !== key) cached = { key, grid: new GridEvaluator(scene, cell) };
  return cached.grid;
}
