import { add, inAnyRoom, len, pointInPoly, sub, wallFrame, wallSegmentPoly } from "./geometry";
import { isDoor, openingMid, withEntrance } from "./plan";
import { roomAt } from "./rules";
import type { Opening, Room, Scene, Vec2, Wall } from "./types";
import { validateScene } from "./validate";

/** 잘못 인식한 구조를 고치는 순수 함수. 고칠 수 없으면 error에 사용자에게 보여 줄 문장을 담는다. */
export type Edit = { scene: Scene; note?: string } | { error: string };
type Rect = [x0: number, y0: number, x1: number, y1: number];

export const ROOM_TYPES: { type: Room["type"]; name: string }[] = [
  { type: "main", name: "방" }, { type: "bedroom", name: "침실" }, { type: "living", name: "거실" }, { type: "kitchen", name: "주방" },
  { type: "bathroom", name: "화장실" }, { type: "entrance", name: "현관" }, { type: "balcony", name: "발코니" }, { type: "other", name: "기타" },
];
export const OPENING_TYPES: { type: Opening["type"]; name: string }[] = [
  { type: "hinged_door", name: "여닫이문" }, { type: "sliding_door", name: "미닫이문" }, { type: "passage", name: "문 없는 통로" }, { type: "window", name: "창" },
];
const NEW_WALL = 0.1, MIN_WALL = 0.3, MIN_OPENING = 0.3, MIN_ROOM = 0.3, SAME = 0.008; // m, m²
const WALL_SNAP = 0.35, LINE_SNAP = 0.12;
const mm = (v: number) => Math.round(v * 1e4) / 1e4;
const mmv = (p: Vec2): Vec2 => [mm(p[0]), mm(p[1])];

export const area = (p: Vec2[]) => Math.abs(p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + a[0] * b[1] - b[0] * a[1]; }, 0)) / 2;
const total = (rooms: Room[]) => rooms.reduce((s, r) => s + area(r.polygon), 0);
const vertical = (w: { start: Vec2; end: Vec2 }) => Math.abs(w.end[1] - w.start[1]) > Math.abs(w.end[0] - w.start[0]);
/** 고치는 데 관련된 벽과 방이 모두 수평·수직인지 */
const straight = (walls: Wall[], rooms: Room[]) =>
  walls.every((w) => Math.min(Math.abs(w.start[0] - w.end[0]), Math.abs(w.start[1] - w.end[1])) < SAME)
  && rooms.every((r) => r.polygon.every((a, i, p) => { const b = p[(i + 1) % p.length]; return Math.min(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])) < SAME; }));

const newId = (scene: Scene, prefix: string) => {
  const used = new Set([...scene.walls, ...scene.openings, ...scene.rooms, ...scene.furniture].map((x) => x.id));
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
};

/** 벽의 [from, to] 구간을 옆으로 grow만큼 넓힌 축 정렬 사각형 */
function rect(w: Wall, from: number, to: number, grow = 0): Rect {
  const p = wallSegmentPoly({ ...w, thickness: w.thickness + 2 * grow }, from, to), xs = p.map((v) => v[0]), ys = p.map((v) => v[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * 수평·수직 도형을 모든 모서리 좌표로 자른 칸에서 계산하고, 이어진 칸 덩어리의 바깥 윤곽을 돌려준다.
 * 소수점 오차로 생기는 실틈을 막으려고 가까운 좌표는 하나로 합친다.
 */
function regions(polys: Vec2[][], rects: Rect[], filled: (p: Vec2) => boolean): Vec2[][] {
  const axis = (k: 0 | 1) => {
    const all = [...polys.flatMap((p) => p.map((v) => v[k])), ...rects.flatMap((r) => [r[k], r[k + 2]])].sort((a, b) => a - b), out: number[] = [];
    for (const v of all) if (!out.length || v - out[out.length - 1] > SAME) out.push(v);
    return out;
  };
  const X = axis(0), Y = axis(1), nx = X.length - 1, ny = Y.length - 1, label = new Int32Array(Math.max(0, nx * ny)).fill(-1);
  const on = (c: number, r: number) => c >= 0 && r >= 0 && c < nx && r < ny && label[r * nx + c] !== -1;
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) if (filled([(X[c] + X[c + 1]) / 2, (Y[r] + Y[r + 1]) / 2])) label[r * nx + c] = 0;
  const out: Vec2[][] = [];
  for (let s = 0; s < label.length; s++) {
    if (label[s] !== 0) continue;
    const id = out.length + 1, cells = [s];
    label[s] = id;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i] % nx, r = Math.floor(cells[i] / nx);
      for (const [a, b] of [[c - 1, r], [c + 1, r], [c, r - 1], [c, r + 1]]) if (on(a, b) && label[b * nx + a] === 0) { label[b * nx + a] = id; cells.push(b * nx + a); }
    }
    // 덩어리를 왼쪽에 두지 않는 변만 모아 잇는다. 안쪽 구멍도 고리가 되므로 가장 큰 고리가 바깥 윤곽이다
    const mine = (c: number, r: number) => on(c, r) && label[r * nx + c] === id, edges = new Map<string, [number, number][]>();
    const push = (a: [number, number], b: [number, number]) => { const k = a.join(); edges.set(k, [...(edges.get(k) ?? []), b]); };
    for (const i of cells) {
      const c = i % nx, r = Math.floor(i / nx);
      if (!mine(c, r - 1)) push([c, r], [c + 1, r]);
      if (!mine(c + 1, r)) push([c + 1, r], [c + 1, r + 1]);
      if (!mine(c, r + 1)) push([c + 1, r + 1], [c, r + 1]);
      if (!mine(c - 1, r)) push([c, r + 1], [c, r]);
    }
    let best: Vec2[] = [];
    while (edges.size) {
      const first = edges.keys().next().value!.split(",").map(Number) as [number, number], loop: [number, number][] = [];
      let at = first, dir: [number, number] = [0, 0];
      do {
        const key = at.join(), next = edges.get(key)!;
        // 모서리만 맞닿은 자리에서는 같은 칸을 따라 도는 쪽(오른쪽 회전)을 고른다
        const pick = next.length > 1 ? Math.max(0, next.findIndex((n) => dir[0] * (n[1] - at[1]) - dir[1] * (n[0] - at[0]) > 0)) : 0, to = next[pick];
        if (next.length > 1) edges.set(key, next.filter((_, k) => k !== pick)); else edges.delete(key);
        loop.push(at);
        dir = [to[0] - at[0], to[1] - at[1]];
        at = to;
      } while (at[0] !== first[0] || at[1] !== first[1]);
      const pts = loop.map(([c, r]): Vec2 => [mm(X[c]), mm(Y[r])]);
      const slim = pts.filter((p, i) => { const a = pts[(i + pts.length - 1) % pts.length], b = pts[(i + 1) % pts.length]; return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1])); });
      if (area(slim) > area(best)) best = slim;
    }
    out.push(best);
  }
  return out;
}
const inRect = (p: Vec2, r: Rect) => p[0] > r[0] && p[0] < r[2] && p[1] > r[1] && p[1] < r[3];

export interface Section { from: number; to: number; left?: string; right?: string }
/** 벽을 양옆의 방이 바뀌는 곳에서 나눈다. 긴 벽 하나가 여러 방에 걸쳐 있어도 누른 구간만 고치기 위해서다. */
export function sections(scene: Scene, w: Wall): Section[] {
  const { u, left, length } = wallFrame(w), off = w.thickness / 2 + 0.1;
  const cuts = [0, length, ...scene.rooms.flatMap((r) => r.polygon.map((p) => { const v = sub(p, w.start); return v[0] * u[0] + v[1] * u[1]; }))]
    .filter((t) => t >= 0 && t <= length).sort((a, b) => a - b);
  const out: Section[] = [];
  for (let i = 1; i < cuts.length; i++) {
    if (cuts[i] - cuts[i - 1] < SAME) continue;
    const mid = add(w.start, u, (cuts[i] + cuts[i - 1]) / 2), l = roomAt(scene, add(mid, left, off))?.id, r = roomAt(scene, add(mid, left, -off))?.id, last = out[out.length - 1];
    if (last && last.left === l && last.right === r) last.to = cuts[i];
    else out.push({ from: last ? last.to : 0, to: cuts[i], left: l, right: r });
  }
  if (out.length) out[out.length - 1].to = length;
  return out;
}
/** 누른 자리의 구간. 다른 벽과 만나는 짧은 자투리를 누르면 옆의 긴 구간을 고른다 */
export function sectionAt(scene: Scene, w: Wall, t: number): Section {
  const all = sections(scene, w), long = all.filter((s) => s.to - s.from >= 0.25), pool = long.length ? long : all;
  const gap = (s: Section) => Math.max(s.from - t, t - s.to, 0);
  return pool.reduce((a, b) => (gap(b) < gap(a) ? b : a));
}

/** 벽에서 [from, to]를 잘라 낸다. 남은 벽은 나뉘고, 잘린 자리의 문과 창은 사라진다. */
function cutWall(scene: Scene, w: Wall, from: number, to: number): Scene {
  const { u, length } = wallFrame(w), keep = [[0, from], [to, length]].filter(([a, b]) => b - a > 0.2); // 모서리에 남는 자투리는 버린다
  let next: Scene = { ...scene, walls: scene.walls.filter((x) => x.id !== w.id), openings: scene.openings.filter((o) => o.wall_id !== w.id) };
  keep.forEach(([a, b], i) => {
    const id = i ? newId({ ...next, walls: [...next.walls, w] }, "wall") : w.id;
    const own = scene.openings.filter((o) => o.wall_id === w.id && o.offset >= a - 1e-3 && o.offset + o.width <= b + 1e-3);
    next = {
      ...next, walls: [...next.walls, { ...w, id, start: mmv(add(w.start, u, a)), end: mmv(add(w.start, u, b)) }],
      openings: [...next.openings, ...own.map((o) => ({ ...o, wall_id: id, offset: Math.max(0, mm(Math.min(o.offset - a, b - a - o.width) - 1e-4)) }))],
    };
  });
  return next;
}

/** 방 구성이 바뀐 뒤의 마무리: 가구의 방을 다시 정하고, 집 밖으로 밀려난 가구는 뺀다 */
function settle(before: Scene, next: Scene): Edit {
  const ids = new Set(next.rooms.map((r) => r.id));
  const furniture = next.furniture.flatMap((f) => {
    const room = roomAt(next, f.center);
    return room ? [ids.has(f.room_id) && room.id === f.room_id ? f : { ...f, room_id: ids.has(f.room_id) && roomAt(before, f.center)?.id !== f.room_id ? f.room_id : room.id }] : ids.has(f.room_id) ? [f] : [];
  });
  const gone = next.furniture.length - furniture.length, scene = { ...next, furniture: gone || furniture.some((f, i) => f !== next.furniture[i]) ? furniture : next.furniture };
  const errors = validateScene(scene);
  return errors.length ? { error: "이렇게는 고칠 수 없습니다. 되돌리거나 다른 자리에서 시도해 주세요" } : { scene, note: gone ? `집 밖이 된 가구 ${gone}개를 뺐습니다` : undefined };
}

/** 전용면적은 그대로인데 집에 포함된 방이 달라졌으므로 크기를 다시 맞춘다. 면적으로 축척을 정하지 않았다면 면적 값을 고친다. */
function fitArea(before: Scene, next: Scene): { scene: Scene; note?: string } {
  const ratio = total(next.rooms) / total(before.rooms), { scale } = next;
  if (scale.source !== "area" || !scale.m_per_px) return { scene: { ...next, scale: { ...scale, area_m2: Math.max(0.01, Math.round(scale.area_m2 * ratio * 100) / 100) } } };
  const k = Math.sqrt(1 / ratio), by = (p: Vec2): Vec2 => mmv([p[0] * k, p[1] * k]);
  const walls = next.walls.map((w) => ({ ...w, start: by(w.start), end: by(w.end), thickness: mm(Math.min(0.6, Math.max(0.02, w.thickness * k))) }));
  const openings = next.openings.map((o) => {
    const room = wallFrame(walls.find((w) => w.id === o.wall_id)!).length, width = Math.max(MIN_OPENING, mm(o.width * k - 1e-4));
    return { ...o, width, offset: Math.max(0, mm(Math.min(o.offset * k, room - width) - 1e-4)) };
  });
  return {
    scene: { ...next, walls, openings, scale: { ...scale, m_per_px: scale.m_per_px * k }, rooms: next.rooms.map((r) => ({ ...r, polygon: r.polygon.map(by) })), furniture: next.furniture.map((f) => ({ ...f, center: by(f.center) })) },
    note: `전용면적 ${scale.area_m2}㎡에 맞춰 집 크기를 다시 계산했습니다`,
  };
}
const joined = (...notes: (string | undefined)[]) => notes.filter(Boolean).join(". ") || undefined;
function finish(before: Scene, next: Scene): Edit {
  const fit = fitArea(before, next), done = settle(before, fit.scene);
  return "error" in done ? done : { scene: done.scene, note: joined(fit.note, done.note) };
}
const TILTED: Edit = { error: "기울어진 벽이 있는 곳은 고칠 수 없습니다" };

// ---- 방 ----
export function editRoom(scene: Scene, id: string, change: Partial<Pick<Room, "name" | "type">>): Edit {
  if (change.name !== undefined && !change.name.trim()) return { error: "방 이름을 입력해 주세요" };
  return { scene: { ...scene, rooms: scene.rooms.map((r) => (r.id === id ? { ...r, ...change } : r)) } };
}

/** 엘리베이터홀처럼 집이 아닌 공간을 뺀다. 그 공간에만 닿아 있던 벽도 함께 지운다. */
export function excludeRoom(scene: Scene, id: string): Edit {
  if (scene.rooms.length < 2) return { error: "방이 하나뿐이라 제외할 수 없습니다" };
  const rooms = scene.rooms.filter((r) => r.id !== id), touch = (s: Section) => s.left === id || s.right === id;
  const doors = scene.openings.filter((o) => {
    if (!isDoor(o)) return false;
    const w = scene.walls.find((w) => w.id === o.wall_id)!, s = sectionAt(scene, w, o.offset + o.width / 2);
    return touch(s) && s.left && s.right; // 제외한 공간과 집 사이의 문. 이제 바깥으로 나가는 문이다
  });
  let next: Scene = { ...scene, rooms };
  for (const w of scene.walls) {
    const all = sections(scene, w), lonely = all.map((s) => touch(s) && !(s.left && s.left !== id) && !(s.right && s.right !== id));
    // 양쪽이 모두 빈 모서리 자투리는 옆 구간이 지워질 때 함께 지운다
    const drop = all.map((s, i) => lonely[i] || (!s.left && !s.right && s.to - s.from < 0.7 && (i === 0 || lonely[i - 1]) && (i === all.length - 1 || lonely[i + 1]) && (lonely[i - 1] || lonely[i + 1])));
    // 뒤에서부터 자르면 앞쪽 구간의 위치가 그대로다
    for (let i = all.length - 1; i >= 0; i--) if (drop[i]) {
      const now = next.walls.find((x) => x.id === w.id);
      if (now) next = cutWall(next, now, all[i].from, Math.min(all[i].to, wallFrame(now).length));
      if (i && !next.walls.some((x) => x.id === w.id)) break;
    }
  }
  if (next.walls.length < 3) return { error: "제외하면 벽이 거의 남지 않습니다" };
  const entrance = next.openings.find((o) => o.is_entrance), reachable = (o: Opening) => {
    const w = next.walls.find((w) => w.id === o.wall_id)!, { left } = wallFrame(w), m = openingMid(next, o), off = w.thickness / 2 + 0.2;
    return inAnyRoom(next, add(m, left, off)) || inAnyRoom(next, add(m, left, -off));
  };
  let moved: string | undefined;
  if (!entrance || !reachable(entrance)) {
    const door = doors.map((d) => next.openings.find((o) => o.id === d.id)).find((o) => o && !o.is_entrance && reachable(o));
    if (!door) return { error: "현관이 사라집니다. 먼저 다른 문을 현관으로 지정해 주세요" };
    next = withEntrance(next, door.id);
    if (entrance) next = { ...next, openings: next.openings.filter((o) => o.id !== entrance.id) };
    moved = "현관을 옮겼습니다. 맞는지 확인해 주세요";
  }
  const done = finish(scene, next);
  return "error" in done ? done : { ...done, note: joined(moved, done.note) };
}

/** 벽으로 둘러싸였는데 방으로 인식되지 않은 자리를 방으로 만든다 */
export function addRoom(scene: Scene, p: Vec2): Edit {
  if (!straight(scene.walls, scene.rooms)) return TILTED;
  if (inAnyRoom(scene, p)) return { error: "이미 방으로 인식된 곳입니다" };
  const bars = scene.walls.map((w) => rect(w, -w.thickness / 2, wallFrame(w).length + w.thickness / 2)), polys = scene.rooms.map((r) => r.polygon);
  if (bars.some((r) => inRect(p, r))) return { error: "벽이 아닌 빈 곳을 눌러 주세요" };
  const edge = (k: number, f: (...v: number[]) => number, pad: number) => f(...bars.map((r) => r[k])) + pad;
  const outer: Rect = [edge(0, Math.min, -1), edge(1, Math.min, -1), edge(2, Math.max, 1), edge(3, Math.max, 1)];
  const found = regions(polys, [...bars, outer], (q) => !bars.some((r) => inRect(q, r)) && !polys.some((r) => pointInPoly(q, r))).filter((r) => pointInPoly(p, r));
  const poly = found.sort((a, b) => area(a) - area(b))[0];
  if (!poly || poly.some((v) => v[0] <= outer[0] + SAME || v[1] <= outer[1] + SAME)) return { error: "벽으로 막힌 공간이 아닙니다. 열린 쪽에 벽을 먼저 그려 주세요" };
  if (area(poly) < MIN_ROOM) return { error: "방으로 만들기에는 너무 좁습니다" };
  return finish(scene, { ...scene, rooms: [...scene.rooms, { id: newId(scene, "room"), name: "새 방", type: "other", polygon: poly }] });
}

// ---- 벽 ----
/** 누른 구간의 벽을 지운다. 양쪽이 다른 방이면 하나로 합친다. */
export function deleteWall(scene: Scene, id: string, t: number): Edit {
  const w = scene.walls.find((w) => w.id === id)!, s = sectionAt(scene, w, t);
  if (s.left && s.right && !straight([w], scene.rooms.filter((r) => r.id === s.left || r.id === s.right))) return TILTED;
  if (!s.left !== !s.right) return { error: "바깥벽은 지울 수 없습니다. 집이 아닌 공간이면 그 방을 제외해 주세요" };
  if (scene.openings.some((o) => o.is_entrance && o.wall_id === id && o.offset < s.to && o.offset + o.width > s.from)) return { error: "현관이 있는 벽입니다. 먼저 다른 문을 현관으로 지정해 주세요" };
  let next = cutWall(scene, w, s.from, s.to);
  if (next.walls.length < 3) return { error: "벽은 3개 이상 있어야 합니다" };
  if (s.left && s.right) {
    const sides = scene.rooms.filter((r) => r.id === s.left || r.id === s.right).sort((a, b) => area(b.polygon) - area(a.polygon)), hole = rect(w, s.from, s.to, 0.1);
    const others = scene.rooms.filter((r) => !sides.includes(r)), polys = sides.map((r) => r.polygon);
    const merged = regions(polys, [hole], (q) => polys.some((r) => pointInPoly(q, r)) || (inRect(q, hole) && !others.some((r) => pointInPoly(q, r.polygon))));
    if (merged.length !== 1) return { error: "두 방을 하나로 합칠 수 없습니다" };
    next = { ...next, rooms: scene.rooms.filter((r) => r !== sides[1]).map((r) => (r === sides[0] ? { ...r, polygon: merged[0] } : r)) };
  }
  return settle(scene, next);
}

/** 그은 선을 수평·수직으로 펴고, 가까운 벽에 닿게 늘린다. 미리 보기에도 쓴다. */
export function snapWall(scene: Scene, a: Vec2, b: Vec2): { start: Vec2; end: Vec2 } {
  const k = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? 0 : 1, o = 1 - k; // k = 벽이 뻗는 축
  let line = a[o];
  const aligned = scene.walls.filter((w) => vertical(w) === (k === 1)).map((w) => w.start[o]).sort((p, q) => Math.abs(p - line) - Math.abs(q - line))[0];
  if (aligned !== undefined && Math.abs(aligned - line) < LINE_SNAP) line = aligned;
  const stops = scene.walls.filter((w) => vertical(w) !== (k === 1) && Math.min(w.start[o], w.end[o]) - 0.2 <= line && Math.max(w.start[o], w.end[o]) + 0.2 >= line).map((w) => ({ at: w.start[k], half: w.thickness / 2 }));
  const snap = (v: number) => { const n = stops.sort((p, q) => Math.abs(p.at - v) - Math.abs(q.at - v))[0]; return n && Math.abs(n.at - v) - n.half < WALL_SNAP ? n.at : v; };
  const [p, q] = [snap(a[k]), snap(b[k])].sort((m, n) => m - n), at = (v: number): Vec2 => (k === 0 ? mmv([v, line]) : mmv([line, v]));
  return { start: at(p), end: at(q) };
}

/** 벽을 세운다. 방을 가로지르면 둘로 나뉜다. */
export function addWall(scene: Scene, a: Vec2, b: Vec2): Edit {
  const line = snapWall(scene, a, b), wall: Wall = { id: newId(scene, "wall"), ...line, thickness: NEW_WALL }, length = len(sub(line.end, line.start));
  if (length < MIN_WALL) return { error: "벽이 너무 짧습니다. 30cm 넘게 그어 주세요" };
  const bar = rect(wall, 0, length), doubled = scene.walls.some((w) => {
    if (vertical(w) !== vertical(wall)) return false;
    const r = rect(w, 0, wallFrame(w).length), ox = Math.min(r[2], bar[2]) - Math.max(r[0], bar[0]), oy = Math.min(r[3], bar[3]) - Math.max(r[1], bar[1]);
    return Math.min(ox, oy) > SAME && Math.max(ox, oy) > 0.1;
  });
  if (doubled) return { error: "이미 벽이 있는 자리입니다" };
  const reach = wallSegmentPoly(wall, 0, length), crossed = scene.rooms.filter((r) => r.polygon.some((p) => inRect(p, bar)) || Array.from({ length: 21 }, (_, i) => add(reach[0], sub(reach[2], reach[0]), i / 20)).some((p) => pointInPoly(p, r.polygon)));
  if (!straight([], crossed)) return TILTED;
  const rooms = scene.rooms.flatMap((r): Room[] => {
    if (!crossed.includes(r)) return [r];
    // 벽이 닿는 방만 다시 계산한다
    const parts = regions([r.polygon], [bar], (q) => pointInPoly(q, r.polygon) && !inRect(q, bar)).filter((p) => area(p) >= MIN_ROOM).sort((m, n) => area(n) - area(m));
    if (parts.length < 2) return [r]; // 방 안에 튀어나온 벽. 방 모양은 그대로 두고 벽만 장애물이 된다
    return parts.map((polygon, i) => (i ? { id: "", name: `${r.name} ${i + 1}`, type: r.type, polygon } : { ...r, polygon }));
  });
  let next: Scene = { ...scene, walls: [...scene.walls, wall], rooms: rooms.filter((r) => r.id) };
  for (const r of rooms) if (!r.id) next = { ...next, rooms: [...next.rooms, { ...r, id: newId(next, "room") }] };
  return settle(scene, next);
}

// ---- 문과 창 ----
/** 벽에서 다른 개구부에 막히지 않은 구간 중 t에 가장 가까운 곳 */
function freeSpan(scene: Scene, w: Wall, t: number, except?: string): [number, number] | null {
  const spans: [number, number][] = [];
  let at = 0;
  for (const o of scene.openings.filter((o) => o.wall_id === w.id && o.id !== except).sort((a, b) => a.offset - b.offset)) { spans.push([at, o.offset]); at = o.offset + o.width; }
  spans.push([at, wallFrame(w).length]);
  const gap = ([a, b]: [number, number]) => Math.max(a - t, t - b, 0);
  return spans.filter(([a, b]) => b - a >= MIN_OPENING).sort((a, b) => gap(a) - gap(b))[0] ?? null;
}
const shaped = (scene: Scene, w: Wall, o: Opening, type: Opening["type"]): Opening => {
  const { id, wall_id, offset, width, is_entrance, confidence } = o, base = { id, wall_id, offset, width, ...(is_entrance !== undefined && { is_entrance }), ...(confidence !== undefined && { confidence }) };
  if (type === "window") return { ...base, type, height: 1.3, sill_height: 0.9 };
  if (type !== "hinged_door") return { ...base, type, height: 2 };
  const { left } = wallFrame(w), l = inAnyRoom(scene, add(openingMid(scene, o), left, w.thickness / 2 + 0.2));
  return { ...base, type, height: 2, hinge: o.hinge ?? "start", swing_side: o.swing_side ?? (l ? "left" : "right"), max_angle: 90 };
};

export function addOpening(scene: Scene, wallId: string, t: number, type: Opening["type"]): Edit {
  const w = scene.walls.find((w) => w.id === wallId)!, s = sectionAt(scene, w, t), span = freeSpan(scene, w, t);
  const from = Math.max(span?.[0] ?? 0, s.from), to = Math.min(span?.[1] ?? 0, s.to);
  if (!span || to - from < MIN_OPENING) return { error: "문이나 창을 넣을 자리가 부족합니다" };
  const width = mm(Math.min(type === "window" ? 1.2 : 0.8, to - from - 2e-4)), offset = Math.max(0, mm(Math.min(Math.max(t - width / 2, from), to - width)));
  const o: Opening = { id: newId(scene, type === "window" ? "win" : "door"), type, wall_id: wallId, offset, width, height: 2 }, next = { ...scene, openings: [...scene.openings, o] };
  return settle(scene, { ...scene, openings: [...scene.openings, shaped(next, w, o, type)] });
}

export function editOpening(scene: Scene, id: string, change: { type?: Opening["type"]; swing?: true; hinge?: true; center?: number; width?: number }): Edit {
  const o = scene.openings.find((o) => o.id === id)!, w = scene.walls.find((w) => w.id === o.wall_id)!;
  let n: Opening = o;
  if (change.type && change.type !== o.type) {
    if (o.is_entrance && change.type !== "hinged_door" && change.type !== "sliding_door") return { error: "현관은 문이어야 합니다. 먼저 다른 문을 현관으로 지정해 주세요" };
    n = shaped(scene, w, o, change.type);
  }
  if (change.swing) n = { ...n, swing_side: n.swing_side === "left" ? "right" : "left" };
  if (change.hinge) n = { ...n, hinge: n.hinge === "start" ? "end" : "start" };
  if (change.center !== undefined || change.width !== undefined) {
    const c = change.center ?? o.offset + o.width / 2, span = freeSpan(scene, w, o.offset + o.width / 2, id);
    if (!span) return { error: "옮길 자리가 없습니다" };
    const width = mm(Math.min(span[1] - span[0] - 2e-4, Math.max(MIN_OPENING, change.width ?? o.width)));
    n = { ...n, width, offset: Math.max(0, mm(Math.min(Math.max(c - width / 2, span[0]), span[1] - width))) };
  }
  return settle(scene, { ...scene, openings: scene.openings.map((x) => (x.id === id ? n : x)) });
}

export function deleteOpening(scene: Scene, id: string): Edit {
  if (scene.openings.find((o) => o.id === id)?.is_entrance) return { error: "현관은 지울 수 없습니다. 먼저 다른 문을 현관으로 지정해 주세요" };
  return { scene: { ...scene, openings: scene.openings.filter((o) => o.id !== id) } };
}
