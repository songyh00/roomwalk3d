import { bounds, fullWallPolys, furniturePoly, overlaps } from "./geometry";
import type { Furniture, Scene, Size, Vec2 } from "./types";

const NEIGHBOR_SNAP = 0.08;
const box = (poly: Vec2[]) => {
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  return { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] };
};
type Box = ReturnType<typeof box>;

/**
 * 마인크래프트식 스냅. 축마다 우선순위: 벽 밀착 > 옆 가구 밀착 > 격자.
 * 격자는 가구의 중심이 아니라 모서리를 맞춘다(폭 55cm 냉장고도 줄이 맞도록).
 * 수평·수직 벽에만 밀착하며, 기울어진 벽은 충돌 검사만 한다.
 */
export function snapFurniture(scene: Scene, item: Furniture, raw: Vec2): Vec2 {
  const b = bounds(scene);
  const start: Vec2 = [Math.min(b.maxX, Math.max(b.minX, raw[0])), Math.min(b.maxY, Math.max(b.minY, raw[1]))];
  const c: Vec2 = [...start];
  const me = box(furniturePoly({ ...item, center: [0, 0] }));
  const half: Vec2 = [me.max[0], me.max[1]];
  const snapped = [false, false];
  const lateral = (o: Box, axis: 0 | 1) => {
    const k = 1 - axis;
    return Math.min(c[k] + half[k], o.max[k]) - Math.max(c[k] - half[k], o.min[k]);
  };

  const walls = fullWallPolys(scene).map((w) => ({ wall: scene.walls.find((x) => x.id === w.id)!, box: box(w.poly) }));
  // 벽을 통과한 상태를 먼저 해소하려고 두 번 돈다(모서리 처리)
  for (let pass = 0; pass < 2; pass++) {
    for (const axis of [0, 1] as const) {
      let best = Infinity, target = c[axis];
      for (const { wall, box: o } of walls) {
        const along = 1 - axis;
        if (Math.abs(wall.start[axis] - wall.end[axis]) > 1e-3 || Math.abs(wall.start[along] - wall.end[along]) < 1e-3) continue;
        if (lateral(o, axis) < 0.01) continue;
        const positive = start[axis] >= (o.min[axis] + o.max[axis]) / 2;
        const goal = positive ? o.max[axis] + half[axis] : o.min[axis] - half[axis];
        const gap = positive ? c[axis] - goal : goal - c[axis]; // 음수 = 벽을 파고듦
        if (gap < scene.settings.wall_snap && Math.abs(goal - c[axis]) < best) { best = Math.abs(goal - c[axis]); target = goal; }
      }
      if (best < Infinity) { c[axis] = target; snapped[axis] = true; }
    }
  }

  const others = scene.furniture.filter((f) => f.id !== item.id).map((f) => box(furniturePoly(f)));
  for (const axis of [0, 1] as const) {
    if (snapped[axis]) continue;
    let best = NEIGHBOR_SNAP, target: number | null = null;
    for (const o of others) {
      if (lateral(o, axis) < 0.01) continue;
      for (const goal of [o.max[axis] + half[axis], o.min[axis] - half[axis]])
        if (Math.abs(goal - c[axis]) < best) { best = Math.abs(goal - c[axis]); target = goal; }
    }
    const g = scene.settings.grid_snap;
    c[axis] = target ?? Math.round((c[axis] - half[axis]) / g) * g + half[axis];
  }
  return [Number(c[0].toFixed(4)), Number(c[1].toFixed(4))];
}

/** 벽이나 다른 가구와 몸체가 겹치지 않으면 true. 문 간섭은 놓기를 막지 않고 경고만 한다. */
export function canPlace(scene: Scene, item: Furniture): boolean {
  const poly = furniturePoly(item);
  return (
    !fullWallPolys(scene).some((w) => overlaps(poly, w.poly)) &&
    !scene.furniture.some((f) => f.id !== item.id && overlaps(poly, furniturePoly(f)))
  );
}

/**
 * 크기를 바꾸되 벽이나 옆 가구에 붙어 있던 면은 그대로 둔다(벽에 붙은 침대를 줄여도 벽에서 떨어지지 않게).
 * 겹치더라도 그대로 돌려준다. '내 치수로는 안 들어간다'를 보여주는 것이 목적이기 때문이다.
 */
export function resizeFurniture(scene: Scene, f: Furniture, size: Size): Furniture {
  const next = { ...f, size };
  if (f.yaw % 90 !== 0) return next;
  const a = box(furniturePoly(f)), b = box(furniturePoly(next)), center: Vec2 = [...f.center];
  const near = [...fullWallPolys(scene).map((w) => box(w.poly)), ...scene.furniture.filter((x) => x.id !== f.id).map((x) => box(furniturePoly(x)))];
  for (const axis of [0, 1] as const) {
    const k = 1 - axis, side = near.filter((o) => Math.min(a.max[k], o.max[k]) - Math.max(a.min[k], o.min[k]) > 0.01);
    const low = side.some((o) => Math.abs(o.max[axis] - a.min[axis]) < 0.02), high = side.some((o) => Math.abs(o.min[axis] - a.max[axis]) < 0.02);
    if (low) center[axis] += a.min[axis] - b.min[axis]; // 양쪽 다 붙어 있으면 왼쪽(위쪽) 기준
    else if (high) center[axis] += a.max[axis] - b.max[axis];
  }
  return { ...next, center: center.map((v) => Number(v.toFixed(4))) as Vec2 };
}
