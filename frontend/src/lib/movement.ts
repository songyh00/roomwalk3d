import { entrancePoint, furniturePoly, pointInPoly, solidWallPolys } from "./geometry";
import type { Scene, Vec2 } from "./types";

export const obstaclePolys = (scene: Scene): Vec2[][] =>
  [...solidWallPolys(scene).map((w) => w.poly), ...scene.furniture.map((f) => furniturePoly(f))];

/** 원과 볼록 다각형이 겹치면 밀어낼 벡터를 돌려준다 */
function pushOut(p: Vec2, r: number, poly: Vec2[]): Vec2 | null {
  let best = Infinity, near: Vec2 = p;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], l2 = ex * ex + ey * ey || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / l2));
    const q: Vec2 = [a[0] + ex * t, a[1] + ey * t], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best) { best = d; near = q; }
  }
  const inside = pointInPoly(p, poly);
  if (!inside && best >= r - 1e-6) return null;
  const k = (inside ? -(best + r) : r - best) / (best || 1);
  return [(p[0] - near[0]) * k, (p[1] - near[1]) * k];
}

const hits = (p: Vec2, r: number, polys: Vec2[][]) => polys.some((o) => pushOut(p, r - 0.002, o));

/** 벽을 따라 미끄러지는 원형 아바타 이동. */
export function moveAvatar(scene: Scene, polys: Vec2[][], from: Vec2, delta: Vec2): Vec2 {
  const r = scene.avatar.body_radius;
  let p: Vec2 = [from[0] + delta[0], from[1] + delta[1]];
  for (let i = 0; i < 6; i++) {
    let moved = false;
    for (const o of polys) {
      const v = pushOut(p, r, o);
      if (v) { p = [p[0] + v[0], p[1] + v[1]]; moved = true; }
    }
    if (!moved) return p;
  }
  if (!hits(p, r, polys)) return p;
  // 끼었을 때: 원래 자리가 멀쩡하면 멈추고, 가구가 아바타 위에 놓인 경우면 현관으로 보낸다
  return hits(from, r, polys) ? entrancePoint(scene) : from;
}

/** 3인칭 카메라의 시야를 막는 것: 벽 전체(열린 문 자리는 통과)와 눈높이쯤 오는 가구 */
export const sightPolys = (scene: Scene): Vec2[][] =>
  [...solidWallPolys(scene).map((w) => w.poly), ...scene.furniture.filter((f) => f.size.h > 1.2).map((f) => furniturePoly(f))];

/** from에서 dir(단위 벡터) 쪽으로 카메라가 물러날 수 있는 거리. 벽과 margin만큼 떨어진다. */
export function chaseDistance(polys: Vec2[][], from: Vec2, dir: Vec2, max: number, margin = 0.12): number {
  const step = 0.04;
  for (let d = step; d <= max; d += step) if (hits([from[0] + dir[0] * d, from[1] + dir[1] * d], margin, polys)) return d - step;
  return max;
}

/** 각도 from을 가까운 쪽으로 돌려 to에 부드럽게 다가간다(rad). max는 초당 최대 회전각 */
export function turnToward(from: number, to: number, dt: number, rate: number, max = Infinity): number {
  const gap = Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return from + Math.sign(gap) * Math.min(Math.abs(gap) * (1 - Math.exp(-rate * dt)), max * dt);
}
