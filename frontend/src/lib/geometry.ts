import type { Clearance, Furniture, Opening, Scene, Vec2, Wall } from "./types";

const RAD = Math.PI / 180;
export const EPS = 0.005; // 5mm 이하의 겹침은 '맞닿음'으로 본다

export const add = (a: Vec2, b: Vec2, k = 1): Vec2 => [a[0] + b[0] * k, a[1] + b[1] * k];
export const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const len = (a: Vec2) => Math.hypot(a[0], a[1]);

/** 가구 로컬(x=좌우, y=앞쪽+) -> 평면 좌표. y가 아래로 증가하므로 양의 yaw는 시계 방향. */
export function toWorld(f: Furniture, p: Vec2): Vec2 {
  const c = Math.cos(f.yaw * RAD), s = Math.sin(f.yaw * RAD);
  const x = f.mirrored ? -p[0] : p[0];
  return [f.center[0] + x * c - p[1] * s, f.center[1] + x * s + p[1] * c];
}

export function furniturePoly(f: Furniture, grow = 0): Vec2[] {
  const w = f.size.w / 2 + grow, d = f.size.d / 2 + grow;
  return ([[-w, -d], [w, -d], [w, d], [-w, d]] as Vec2[]).map((p) => toWorld(f, p));
}

/** 분리축 정리. 양수면 떨어진 거리(하한), 음수면 겹친 깊이. 두 다각형은 볼록해야 한다. */
export function signedGap(a: Vec2[], b: Vec2[]): number {
  let best = -Infinity;
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const e = sub(poly[(i + 1) % poly.length], poly[i]);
      const l = len(e);
      if (l < 1e-9) continue;
      const nx = -e[1] / l, ny = e[0] / l;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const p of a) { const t = p[0] * nx + p[1] * ny; a0 = Math.min(a0, t); a1 = Math.max(a1, t); }
      for (const p of b) { const t = p[0] * nx + p[1] * ny; b0 = Math.min(b0, t); b1 = Math.max(b1, t); }
      best = Math.max(best, b0 - a1, a0 - b1);
    }
  }
  return best;
}

export const overlaps = (a: Vec2[], b: Vec2[]) => signedGap(a, b) < -EPS;

export function pointInPoly(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export const inAnyRoom = (scene: Scene, p: Vec2) => scene.rooms.some((r) => pointInPoly(p, r.polygon));

export function wallFrame(w: Wall) {
  const v = sub(w.end, w.start), length = len(v);
  const u: Vec2 = [v[0] / length, v[1] / length];
  return { u, left: [u[1], -u[0]] as Vec2, length }; // left: start->end 방향 기준 왼쪽
}

/** 벽 위의 [from, to] 구간을 두께를 가진 사각형으로 */
export function wallSegmentPoly(w: Wall, from: number, to: number): Vec2[] {
  const { u, left } = wallFrame(w);
  const t = w.thickness / 2, a = add(w.start, u, from), b = add(w.start, u, to);
  return [add(a, left, t), add(b, left, t), add(b, left, -t), add(a, left, -t)];
}

export interface WallPiece { wall: Wall; from: number; to: number; bottom: number; top: number }

/** 개구부를 뺀 벽 조각. 충돌에는 bottom=0인 조각, 렌더링에는 전부 쓴다. */
export function wallPieces(scene: Scene): WallPiece[] {
  const H = scene.ceiling_height.value;
  return scene.walls.flatMap((wall) => {
    const { length } = wallFrame(wall);
    const out: WallPiece[] = [];
    let cursor = 0;
    const ops = scene.openings.filter((o) => o.wall_id === wall.id).sort((a, b) => a.offset - b.offset);
    for (const o of ops) {
      if (o.offset > cursor) out.push({ wall, from: cursor, to: o.offset, bottom: 0, top: H });
      const end = o.offset + o.width, sill = o.type === "window" ? o.sill_height ?? 0 : 0;
      if (sill > 0) out.push({ wall, from: o.offset, to: end, bottom: 0, top: sill });
      if (sill + o.height < H) out.push({ wall, from: o.offset, to: end, bottom: sill + o.height, top: H });
      cursor = end;
    }
    if (cursor < length) out.push({ wall, from: cursor, to: length, bottom: 0, top: H });
    return out;
  });
}

/** 걸어서 지나갈 수 없는 벽. 실내 문은 열린 것으로, 현관문은 닫힌 것으로 본다. */
export function solidWallPolys(scene: Scene): { id: string; poly: Vec2[] }[] {
  const solid = wallPieces(scene)
    .filter((p) => p.bottom === 0)
    .map((p) => ({ id: p.wall.id, poly: wallSegmentPoly(p.wall, p.from, p.to) }));
  for (const o of scene.openings.filter((o) => o.is_entrance)) {
    const w = scene.walls.find((w) => w.id === o.wall_id)!;
    solid.push({ id: w.id, poly: wallSegmentPoly(w, o.offset, o.offset + o.width) });
  }
  return solid;
}

/** 문 자리까지 포함한 벽 전체. 가구는 문틀 안에 놓일 수 없으므로 배치 판정에 쓴다. */
export const fullWallPolys = (scene: Scene) =>
  scene.walls.map((w) => ({ id: w.id, poly: wallSegmentPoly(w, 0, wallFrame(w).length) }));

/**
 * 문이 휩쓰는 부채꼴(볼록 다각형).
 * extra: 여유(주의) 판정용으로 반경만 늘린다. 옆 벽에 붙은 문이 항상 '주의'가 되지 않도록 옆 방향은 원래 폭으로 자른다.
 */
export function sectorPoly(hinge: Vec2, closed: Vec2, open: Vec2, r: number, angle: number, extra = 0): Vec2[] {
  const n = Math.max(8, Math.ceil(angle / 6)), R = r + extra, pts: Vec2[] = [hinge];
  for (let i = 0; i <= n; i++) {
    const t = (angle * RAD * i) / n;
    const a = Math.max(-r, Math.min(r, R * Math.cos(t))), b = R * Math.sin(t);
    pts.push([hinge[0] + closed[0] * a + open[0] * b, hinge[1] + closed[1] * a + open[1] * b]);
  }
  return pts;
}

export function doorSector(scene: Scene, o: Opening, extra = 0): Vec2[] | null {
  if (o.type !== "hinged_door") return null;
  const w = scene.walls.find((w) => w.id === o.wall_id);
  if (!w) return null;
  const { u, left } = wallFrame(w);
  const open: Vec2 = o.swing_side === "left" ? left : [-left[0], -left[1]];
  const atStart = o.hinge === "start";
  const base = add(w.start, u, atStart ? o.offset : o.offset + o.width);
  const closed: Vec2 = atStart ? u : [-u[0], -u[1]];
  return sectorPoly(add(base, open, w.thickness / 2), closed, open, o.width, o.max_angle ?? 90, extra);
}

/** 가구 클리어런스 영역을 평면 좌표 볼록 다각형으로 */
export function clearancePoly(f: Furniture, c: Clearance, extra = 0): Vec2[] {
  const { w, d } = f.size;
  const lateral = c.side === "front" || c.side === "back";
  const L = lateral ? w : d;
  const u: Vec2 = lateral ? [1, 0] : [0, 1];
  const n: Vec2 = { front: [0, 1], back: [0, -1], left: [-1, 0], right: [1, 0] }[c.side] as Vec2;
  const face = lateral ? d / 2 : w / 2;
  const at = (s: number, depth: number): Vec2 => add(add([0, 0], u, (s - 0.5) * L), n, face + depth);
  let local: Vec2[];
  if (c.kind === "swing") {
    const start = c.hinge === "start";
    const closed: Vec2 = start ? u : [-u[0], -u[1]];
    local = sectorPoly(at(start ? c.span[0] : c.span[1], 0), closed, n, (c.span[1] - c.span[0]) * L, c.max_angle ?? 90, extra);
  } else {
    const depth = (c.depth ?? 0) + extra;
    local = [at(c.span[0], 0), at(c.span[1], 0), at(c.span[1], depth), at(c.span[0], depth)];
  }
  return local.map((p) => toWorld(f, p));
}

/** 현관 바로 안쪽 지점: 아바타 시작 위치이자 동선 탐색의 출발점 */
export function entrancePoint(scene: Scene): Vec2 {
  const o = scene.openings.find((o) => o.is_entrance);
  const w = o && scene.walls.find((w) => w.id === o.wall_id);
  if (o && w) {
    const { u, left } = wallFrame(w);
    const mid = add(w.start, u, o.offset + o.width / 2);
    for (const side of [1, -1]) {
      const p = add(mid, left, side * (w.thickness / 2 + scene.avatar.body_radius + 0.08));
      if (inAnyRoom(scene, p)) return p;
    }
  }
  const poly = scene.rooms[0].polygon;
  return [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];
}

export function bounds(scene: Scene) {
  const pts = scene.rooms.flatMap((r) => r.polygon);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

/** Three.js의 fov는 수직 화각이다. 수평 화각을 화면비에 맞춰 변환한다. */
export const verticalFov = (horizontalDeg: number, aspect: number) =>
  (2 * Math.atan(Math.tan((horizontalDeg * RAD) / 2) / aspect)) / RAD;

export const eyeHeight = (height: number) => height * 0.935;
