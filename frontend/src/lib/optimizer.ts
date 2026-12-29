import { analyze, pathTrouble } from "./analysis";
import { add, clearancePoly, doorSector, fullWallPolys, furniturePoly, overlaps, pointInPoly, signedGap, solidWallPolys, sub, len } from "./geometry";
import { GridEvaluator, type GridEval } from "./grid";
import { entranceZone, insideRoom, isBed, RULES, SIDE_TO_WALL, windowZones } from "./rules";
import { snapFurniture } from "./snap";
import type { Analysis, Conflict, Furniture, Scene, Vec2 } from "./types";

/**
 * 가구 배치 최적화.
 *  1) 가구마다 지정된 방의 벽면 후보를 만들고, 혼자서도 불가능한 후보를 버린다.
 *  2) 후보 쌍의 양립 여부를 표로 만든다. 이후 겹침·문·의자 검사는 표 조회로 끝난다.
 *  3) 5cm 격자로 동선을 평가하며 탐색한다(repair: 이동 개수 순 전수 탐색, auto: Simulated Annealing).
 *  4) 상위 안을 화면과 똑같은 2.5cm analyze()로 재검증해 '불가' 0건만 내보낸다.
 */
export type Mode = "repair" | "auto";
export interface Metrics { blocked: number; warnings: number; passable: number; openDiameter: number; minWidth: number }
export interface Move { id: string; label: string; distance: number; rotated: boolean }
export interface Proposal { furniture: Furniture[]; moves: Move[]; metrics: Metrics; score: number }
export interface Outcome {
  mode: Mode;
  status: "ok" | "not_needed" | "infeasible";
  before: Metrics;
  proposals: Proposal[];
  reasons: string[];
  /** repair에서 더 적은 이동으로는 안 된다는 것을 후보 전체에서 확인했으면 true */
  minimal: boolean;
  stats: { ms: number; prepareMs: number; evaluations: number; candidates: number };
}
export interface Options { budgetMs?: number; seed?: number }

const SEARCH_CELL = 0.05, STEP = 0.1;
const W = { open: 6, width: 4, soft: 1, move: 2 }; // 개방 반경 1m = 6점, 통로 폭 1m = 4점, 이동 1m = -2점

interface Cand { f: Furniture; body: Vec2[]; box: Box; zones: Zone[]; penalty: number; ok: boolean }
interface Zone { poly: Vec2[]; box: Box; required: boolean }
type Box = [number, number, number, number];

const boxOf = (p: Vec2[]): Box => {
  const b: Box = [Infinity, -Infinity, Infinity, -Infinity];
  for (const [x, y] of p) { b[0] = Math.min(b[0], x); b[1] = Math.max(b[1], x); b[2] = Math.min(b[2], y); b[3] = Math.max(b[3], y); }
  return b;
};
const touch = (a: Box, b: Box) => a[0] < b[1] && b[0] < a[1] && a[2] < b[3] && b[2] < a[3];
const hits = (a: Vec2[], ab: Box, b: Vec2[], bb: Box) => touch(ab, bb) && overlaps(a, b);

const zonesOf = (f: Furniture): Zone[] => f.clearances.map((c) => {
  const poly = clearancePoly(f, c);
  return { poly, box: boxOf(poly), required: c.required };
});
/** a의 클리어런스에 b의 몸체가 들어왔을 때. -1 = 불가, 0 이상 = 감점 */
function zoneCost(zones: Zone[], body: Vec2[], box: Box): number {
  let cost = 0;
  for (const z of zones) {
    if (!hits(z.poly, z.box, body, box)) continue;
    if (z.required) return -1;
    cost += 1 + 4 * Math.min(0.6, -signedGap(z.poly, body)); // 깊이 침범할수록 크게
  }
  return cost;
}
function pairCost(a: Cand, b: Cand): number {
  if (hits(a.body, a.box, b.body, b.box)) return -1;
  const x = zoneCost(a.zones, b.body, b.box);
  if (x < 0) return -1;
  const y = zoneCost(b.zones, a.body, a.box);
  return y < 0 ? -1 : x + y;
}

function random(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

class Problem {
  readonly still: Furniture[];
  readonly items: Furniture[];
  /** items와 같은 순서. repair에서는 0번이 현재 자리다. */
  readonly cands: Cand[][];
  private table: Float32Array[][] = [];
  private stillC: Cand[];
  private grid: GridEvaluator;
  private empty: GridEval;
  private fine: GridEvaluator | null = null; private fineEmpty: GridEval | null = null;
  private walls: { poly: Vec2[]; box: Box }[]; private frames: { poly: Vec2[]; box: Box }[];
  evaluations = 0;

  constructor(readonly scene: Scene, readonly keepCurrent: boolean) {
    this.still = scene.furniture.filter((f) => f.fixed || f.locked);
    this.items = scene.furniture.filter((f) => !f.fixed && !f.locked);
    this.stillC = this.still.map((f) => this.make(f));
    const wrap = (w: { poly: Vec2[] }) => ({ poly: w.poly, box: boxOf(w.poly) });
    this.walls = solidWallPolys(scene).map(wrap); this.frames = fullWallPolys(scene).map(wrap);
    this.cands = this.items.map((f) => {
      const list = this.wallCandidates(f);
      if (!keepCurrent) return list;
      const now = this.make(f), room = scene.rooms.find((r) => r.id === f.room_id)!;
      now.ok = pointInPoly(f.center, room.polygon) && this.settle(now, false);
      return [now, ...list];
    });
    this.items.forEach((_, i) => {
      this.table.push([]);
      for (let j = i + 1; j < this.items.length; j++) {
        const A = this.cands[i], B = this.cands[j], t = new Float32Array(A.length * B.length);
        for (let a = 0; a < A.length; a++) for (let b = 0; b < B.length; b++) t[a * B.length + b] = pairCost(A[a], B[b]);
        this.table[i][j] = t;
      }
    });
    this.grid = new GridEvaluator(scene, SEARCH_CELL);
    this.empty = this.grid.evaluate(scene.furniture.filter((f) => f.fixed));
  }

  private make(f: Furniture): Cand {
    const body = furniturePoly(f);
    return { f, body, box: boxOf(body), zones: zonesOf(f), penalty: 0, ok: true };
  }

  /** 움직이지 않는 것(벽·문·창·고정 가구)과의 관계를 확정한다. rules=false면 생활 규칙은 적용하지 않는다. */
  private settle(c: Cand, rules: boolean): boolean {
    const { scene } = this, f = c.f;
    if (f.size.h > scene.ceiling_height.value) return false;
    if (this.frames.some((w) => hits(c.body, c.box, w.poly, w.box))) return false;
    for (const o of scene.openings) {
      const zone = doorSector(scene, o);
      if (!zone) continue;
      if (overlaps(zone, c.body)) return false;
      if (overlaps(doorSector(scene, o, scene.settings.warn_margin)!, c.body)) c.penalty += 0.3;
    }
    for (const w of this.walls) {
      const z = zoneCost(c.zones, w.poly, w.box);
      if (z < 0) return false;
      c.penalty += z;
    }
    for (const s of this.stillC) {
      const p = pairCost(c, s);
      if (p < 0) return false;
      c.penalty += p;
    }
    for (const w of windowZones(scene)) if (f.size.h > w.sill && overlaps(c.body, w.poly)) c.penalty += 2;
    const entry = entranceZone(scene), inEntry = !!entry && overlaps(entry, c.body);
    if (inEntry && rules) return false;
    if (inEntry) c.penalty += 2;
    if (rules && !isBed(f)) {
      const front = clearancePoly(f, { id: "front", kind: "access", label: "", side: "front", span: [0, 1], depth: RULES.frontSpace, required: true });
      if (this.walls.some((w) => overlaps(front, w.poly))) return false;
    }
    return true;
  }

  private wallCandidates(f: Furniture): Cand[] {
    const { scene } = this, room = scene.rooms.find((r) => r.id === f.room_id);
    if (!room) return [];
    const base: Scene = { ...scene, furniture: [] }, out: Cand[] = [], seen = new Set<string>();
    const poly = room.polygon;
    for (let e = 0; e < poly.length; e++) {
      const a = poly[e], v = sub(poly[(e + 1) % poly.length], a), L = len(v);
      if (L < 0.1) continue;
      const u: Vec2 = [v[0] / L, v[1] / L];
      let n: Vec2 = [-u[1], u[0]];
      if (!pointInPoly(add(add(a, u, L / 2), n, 0.02), poly)) n = [-n[0], -n[1]];
      const back = (Math.atan2(-n[0], n[1]) * 180) / Math.PI; // 등을 벽에 붙이는 yaw
      const turns = SIDE_TO_WALL.includes(f.type) ? [0, 90, 270] : [0];
      for (const turn of turns) {
        const yaw = Number(((back + turn + 720) % 360).toFixed(2)) % 360;
        const half = turn ? f.size.d / 2 : f.size.w / 2, depth = turn ? f.size.w / 2 : f.size.d / 2;
        if (2 * half > L + 0.03) continue;
        const spots = [L - half];
        for (let s = half; s < L - half; s += STEP) spots.push(s);
        for (const s of spots) {
          // 뒤쪽이 실제 벽인지(벽 없이 이어진 공간의 경계가 아닌지) 양 끝과 가운데에서 확인
          if (![-0.9, 0, 0.9].every((k) => { const p = add(add(a, u, s + k * half), n, -0.04); return this.frames.some((w) => pointInPoly(p, w.poly)); })) continue;
          let g: Furniture = { ...f, yaw, center: add(add(a, u, s), n, depth).map((x) => Number(x.toFixed(3))) as Vec2 };
          const gb = furniturePoly(g), box = boxOf(gb);
          if (this.frames.some((w) => hits(gb, box, w.poly, w.box))) g = { ...g, center: snapFurniture(base, g, g.center) }; // 폴리곤과 벽 면이 몇 cm 어긋난 도면
          const id = `${g.center}|${yaw}`;
          if (seen.has(id)) continue;
          seen.add(id);
          if (!insideRoom(g, room)) continue;
          const c = this.make(g);
          if (!this.settle(c, true)) continue;
          if (turn && !isBed(f)) c.penalty += 1.5; // 책상 옆면만 벽에 붙으면 방 가운데로 튀어나온다
          const gap = Math.min(s - half, L - half - s);
          if (gap > 0.02 && gap < 0.3) c.penalty += 0.6; // 구석에 남는 쓸모없는 틈
          out.push(c);
        }
      }
    }
    return out;
  }

  pair(i: number, a: number, j: number, b: number): number {
    return i < j ? this.table[i][j][a * this.cands[j].length + b] : this.table[j][i][b * this.cands[i].length + a];
  }
  /** 표만으로 본 감점 합. 양립할 수 없으면 -1. x[k] < 0은 아직 놓지 않은 가구 */
  soft(x: number[]): number {
    let sum = 0;
    for (let i = 0; i < x.length; i++) {
      if (x[i] < 0) continue;
      const c = this.cands[i][x[i]];
      if (!c.ok) return -1;
      sum += c.penalty;
      for (let j = i + 1; j < x.length; j++) {
        if (x[j] < 0) continue;
        const p = this.pair(i, x[i], j, x[j]);
        if (p < 0) return -1;
        sum += p;
      }
    }
    return sum;
  }
  layout(x: number[]): Furniture[] {
    const at = new Map(this.items.map((f, i) => [f.id, x[i] < 0 ? null : this.cands[i][x[i]].f]));
    return this.scene.furniture.flatMap((f) => { const g = at.has(f.id) ? at.get(f.id)! : f; return g ? [g] : []; });
  }
  /** 5cm 격자 평가. 동선이 막히면 null */
  quality(x: number[]): number | null {
    const soft = this.soft(x);
    if (soft < 0) return null;
    this.evaluations++;
    const furniture = this.layout(x), e = this.grid.evaluate(furniture);
    const never = this.empty.unreachable.length; // 원래 못 가는 고정 가구 수
    if (pathTrouble(e, this.empty, 0.1) || e.unreachable.length > never) return null;
    return e.area + W.open * this.openness(e) + W.width * this.width(e, furniture) - W.soft * soft;
  }
  /** 정식 analyze() 전에 2.5cm 격자로 동선만 빠르게 거른다. 5cm에서는 좁은 틈이 반올림으로 통과할 수 있다. */
  passesFine(x: number[]): boolean {
    this.fine ??= new GridEvaluator(this.scene, this.scene.settings.analysis_cell);
    this.fineEmpty ??= this.fine.evaluate(this.scene.furniture.filter((f) => f.fixed));
    const e = this.fine.evaluate(this.layout(x));
    return !pathTrouble(e, this.fineEmpty) && e.unreachable.length <= this.fineEmpty.unreachable.length;
  }
  /** 옮길 가구가 있는 방들의 개방 반경 합 */
  openness(e: Pick<GridEval, "open">) {
    const rooms = new Set(this.items.map((f) => f.room_id));
    return e.open.reduce((s, o) => s + (rooms.has(o.room_id) ? o.radius : 0), 0);
  }
  private width(e: GridEval, furniture: Furniture[]) {
    const ids = new Set(this.scene.furniture.filter((f) => !f.fixed).map((f) => f.id)); // 고정한 세탁기로 가는 길도 포함
    let s = 0, n = 0, min = 0.9;
    furniture.forEach((f, k) => { if (ids.has(f.id)) { const w = Math.min(0.9, e.widths[k]); s += w; n++; min = Math.min(min, w); } });
    return n ? (s / n + min) / 2 : 0; // 평균만 보면 한 곳이 아주 좁은 안을 놓친다
  }
  moves(x: number[]): Move[] { return movesBetween(this.items, this.layout(x)); }
}

const angle = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
export function movesBetween(before: Furniture[], after: Furniture[]): Move[] {
  return before.flatMap((f) => {
    const g = after.find((g) => g.id === f.id);
    if (!g) return [];
    const distance = len(sub(f.center, g.center)), rotated = angle(f.yaw, g.yaw) > 1;
    return distance > 0.005 || rotated ? [{ id: f.id, label: f.label, distance, rotated }] : [];
  });
}
const moveCost = (m: Move[]) => m.reduce((s, x) => s + x.distance + (x.rotated ? 0.5 : 0), 0);
/** 두 배치가 사용자 눈에 다른 안인지: 50cm 넘게 옮겨졌거나 회전한 가구 수 */
const differs = (a: Furniture[], b: Furniture[]) => movesBetween(a, b).filter((m) => m.distance > 0.5 || m.rotated).length;

export function metricsOf(scene: Scene, a: Analysis): Metrics {
  const loose = scene.furniture.filter((f) => !f.fixed);
  const used = loose.length ? loose : scene.furniture; // 빈집이면 모든 방을 본다
  const rooms = new Set(used.length ? used.map((f) => f.room_id) : scene.rooms.map((r) => r.id)), open = a.open_circles.filter((o) => rooms.has(o.room_id));
  const blocked = a.conflicts.filter((c) => c.level === "blocked").length;
  return {
    blocked, warnings: a.conflicts.length - blocked, passable: a.passable_area_m2,
    openDiameter: open.length ? (2 * open.reduce((s, o) => s + o.radius, 0)) / rooms.size : 0,
    minWidth: loose.length ? Math.min(...loose.map((f) => a.passage_widths[f.id])) : 0,
  };
}

const conflictKey = (c: Conflict) => `${c.type}|${c.source_id}|${c.target_id}|${c.clearance_id ?? ""}`;

interface Found { x: number[]; score: number }

function anneal(p: Problem, rnd: () => number, until: number, objective: (x: number[]) => number | null, start: () => number[] | null, pool: Found[]) {
  const n = p.items.length;
  const compatible = (x: number[], k: number) => p.cands[k].flatMap((c, a) => (c.ok && x.every((v, q) => q === k || v < 0 || p.pair(k, a, q, v) >= 0) ? [a] : []));
  const span = (until - performance.now()) / 4;
  while (performance.now() < until) {
    const first = start();
    if (!first) continue;
    let x: number[] = first;
    let s = objective(x);
    if (s === null) continue;
    pool.push({ x, score: s });
    const t0 = performance.now();
    for (let t = 0; t < span; t = performance.now() - t0) {
      if (performance.now() >= until) break;
      const T = Math.pow(0.02, t / span), y: number[] = [...x], i = Math.floor(rnd() * n), r = rnd();
      if (r < 0.25 && n > 1) { // 두 개를 들어내고 다시 놓기(자리 바꾸기 포함)
        const j = (i + 1 + Math.floor(rnd() * (n - 1))) % n;
        y[i] = y[j] = -1;
        for (const k of rnd() < 0.5 ? [i, j] : [j, i]) { const c = compatible(y, k); y[k] = c.length ? c[Math.floor(rnd() * c.length)] : -1; }
        if (y[i] < 0 || y[j] < 0) continue;
      } else {
        const here = p.cands[i][x[i]].f.center;
        let c = compatible(y, i).filter((a) => a !== x[i]);
        if (r < 0.65) c = c.filter((a) => len(sub(p.cands[i][a].f.center, here)) < 0.45); // 조금 밀기
        if (!c.length) continue;
        y[i] = c[Math.floor(rnd() * c.length)];
      }
      const v = objective(y);
      if (v === null) continue;
      pool.push({ x: y, score: v });
      if (v >= s || Math.exp((v - s) / T) > rnd()) { x = y; s = v; }
    }
  }
}

/** 좁은 가구부터 무작위로 채운다. prefer0이면 현재 자리를 우선한다. */
function construct(p: Problem, rnd: () => number, prefer0: number, skip = -1, tries = 30): number[] | null {
  const order = p.items.map((_, i) => i).filter((i) => i !== skip).sort((a, b) => p.cands[a].length - p.cands[b].length);
  for (let t = 0; t < tries; t++) {
    const x = p.items.map(() => -1);
    let ok = true;
    for (const i of order) {
      const c = p.cands[i].flatMap((c, a) => (c.ok && x.every((v, q) => v < 0 || p.pair(i, a, q, v) >= 0) ? [a] : []));
      if (!c.length) { ok = false; break; }
      x[i] = prefer0 && c[0] === 0 && rnd() < prefer0 ? 0 : c[Math.floor(rnd() * c.length)];
    }
    if (ok) return x;
  }
  return null;
}

/** 정확히 k개(1 또는 2)만 옮기는 방법을 후보 전체에서 찾는다. */
function repairExactly(p: Problem, k: 1 | 2, until: number): { found: Found[]; complete: boolean } {
  const n = p.items.length, zero = p.items.map(() => 0);
  const cost = p.items.map((f, i) => p.cands[i].map((c) => moveCost(movesBetween([f], [c.f]))));
  if (k > n) return { found: [], complete: true };
  const options: { x: number[]; c: number }[] = [];
  for (let i = 0; i < n; i++) for (let j = k === 1 ? i : i + 1; j < (k === 1 ? i + 1 : n); j++) {
    const rest = zero.map((_, q) => (q === i || q === j ? -1 : 0));
    if (p.soft(rest) < 0) continue; // 남겨 둘 가구끼리 이미 문제가 있다
    const fit = (q: number) => p.cands[q].flatMap((c, a) => (a > 0 && c.ok && rest.every((v, r) => v < 0 || p.pair(q, a, r, v) >= 0) ? [a] : []));
    const A = fit(i), B = k === 1 ? [] : fit(j);
    for (const a of A) {
      if (k === 1) { const x = [...zero]; x[i] = a; options.push({ x, c: cost[i][a] }); continue; }
      for (const b of B) if (p.pair(i, a, j, b) >= 0) { const x = [...zero]; x[i] = a; x[j] = b; options.push({ x, c: cost[i][a] + cost[j][b] }); }
    }
  }
  options.sort((a, b) => a.c - b.c); // 적게 움직이는 것부터
  const found: Found[] = [];
  let worst = Infinity;
  for (const o of options) {
    if (performance.now() > until) return { found, complete: false };
    if (found.length >= 60 || o.c > worst) break;
    const q = p.quality(o.x);
    if (q === null) continue;
    found.push({ x: o.x, score: q - W.move * o.c });
    worst = Math.min(worst, o.c + 1.5); // 가장 가까운 해보다 1.5m 넘게 더 움직이는 안은 보지 않는다
  }
  return { found, complete: true };
}

export function optimize(scene: Scene, mode: Mode, { budgetMs = 1200, seed = 7 }: Options = {}): Outcome {
  const t0 = performance.now(), rnd = random(seed);
  const beforeA = analyze(scene), before = metricsOf(scene, beforeA);
  const p = new Problem(scene, mode === "repair"), prepareMs = performance.now() - t0;
  const done = (status: Outcome["status"], proposals: Proposal[], reasons: string[], minimal = false): Outcome => ({
    mode, status, before, proposals, reasons, minimal,
    stats: { ms: performance.now() - t0, prepareMs, evaluations: p.evaluations, candidates: p.cands.reduce((s, c) => s + c.length, 0) },
  });
  // 고정 옵션끼리의 문제(도면 오류 등)는 가구를 옮겨 해결할 수 없으므로 제외한다
  const given = new Set(analyze({ ...scene, furniture: scene.furniture.filter((f) => f.fixed) }).conflicts.map(conflictKey));
  const problems = (a: Analysis) => a.conflicts.filter((c) => c.level === "blocked" && !given.has(conflictKey(c)));

  if (mode === "repair" && !problems(beforeA).length) return done("not_needed", [], ["고칠 문제가 없습니다"]);
  if (!p.items.length) return done("infeasible", [], ["옮길 수 있는 가구가 없습니다. 고정을 풀어 주세요"]);

  // 고정한 가구 자체가 문제면 나머지를 어떻게 옮겨도 풀리지 않는다
  const stuck = problems(analyze({ ...scene, furniture: p.still }));
  if (stuck.length)
    return done("infeasible", [], ["고정한 가구에 이미 문제가 있습니다. 고정을 풀거나 직접 옮겨 주세요", ...stuck.slice(0, 2).map((c) => c.message)]);

  /** 2.5cm로 재검증하고, 서로 다른 안 3개를 고른다 */
  const verify = (found: Found[], minDiff: number): Proposal[] => {
    const out: Proposal[] = [], seen = new Set<string>(), ranked = [...found].sort((a, b) => b.score - a.score);
    let checks = 0, fine = 0;
    for (const c of ranked) {
      const id = c.x.join();
      if (seen.has(id)) continue;
      seen.add(id);
      const furniture = p.layout(c.x);
      if (out.some((o) => differs(o.furniture, furniture) < minDiff)) continue;
      if (++fine > 150 || checks >= 25) break;
      if (!p.passesFine(c.x)) continue;
      checks++;
      const a = analyze({ ...scene, furniture });
      if (problems(a).length) continue;
      out.push({ furniture, moves: movesBetween(scene.furniture, furniture), metrics: metricsOf({ ...scene, furniture }, a), score: c.score });
      if (out.length === 3) break;
    }
    return out;
  };

  const start = performance.now();
  if (mode === "repair") {
    let complete = true;
    for (const k of [1, 2] as const) {
      const r = repairExactly(p, k, start + budgetMs * 1.5), proposals = verify(r.found, 1);
      if (proposals.length) return done("ok", proposals, [], complete); // complete: 더 적은 개수를 끝까지 확인했는지
      complete &&= r.complete;
    }
    // 3개 이상 옮겨야 한다: 이동 개수에 큰 벌점을 준 SA(최소라는 보장은 없다)
    const pool: Found[] = [];
    const objective = (x: number[]) => { const q = p.quality(x), m = p.moves(x); return q === null ? null : q - 5 * m.length - W.move * moveCost(m); };
    anneal(p, rnd, performance.now() + budgetMs, objective, () => construct(p, rnd, 0.7), pool);
    const fewest = Math.min(...pool.map((f) => p.moves(f.x).length));
    const more = verify(pool.filter((f) => p.moves(f.x).length === fewest), 1);
    const any = more.length ? more : verify(pool, 1);
    if (any.length) return done("ok", any, []);
  } else {
    const pool: Found[] = [];
    anneal(p, rnd, start + budgetMs, (x) => p.quality(x), () => construct(p, rnd, 0), pool);
    const out = verify(pool, Math.min(2, p.items.length));
    if (out.length) return done("ok", out, []);
  }
  return done("infeasible", [], explain(p, rnd, problems));
}

/** 해를 찾지 못했을 때 무엇을 바꾸면 되는지 알려준다 */
function explain(p: Problem, rnd: () => number, problems: (a: Analysis) => Conflict[]): string[] {
  const { scene } = p, room = (f: Furniture) => scene.rooms.find((r) => r.id === f.room_id)?.name ?? "방";
  const nowhere = p.items.filter((_, i) => !p.cands[i].some((c) => c.ok));
  if (nowhere.length)
    return nowhere.map((f) => `${f.label} ${Math.round(f.size.w * 100)}×${Math.round(f.size.d * 100)}cm: ${room(f)}의 벽면에 놓을 자리가 없습니다. 크기를 줄이거나 다른 방을 지정해 보세요`);
  const fixes: string[] = [];
  p.items.forEach((f, i) => {
    const until = performance.now() + 200;
    while (performance.now() < until) {
      const x = construct(p, rnd, 0, i, 5);
      if (x && p.quality(x) !== null && !problems(analyze({ ...scene, furniture: p.layout(x) })).length) { fixes.push(`${f.label} (${room(f)})`); return; }
    }
  });
  return fixes.length
    ? ["지금 짐을 모두 넣는 배치를 찾지 못했습니다", `하나만 빼거나 다른 방으로 옮기면 들어갑니다: ${fixes.join(", ")}`]
    : ["지금 짐을 모두 넣는 배치를 찾지 못했습니다", "가구를 2개 이상 줄이거나 크기를 바꿔야 할 수 있습니다"];
}
