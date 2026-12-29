import * as THREE from "three";
import type { Vec2 } from "../lib/types";

export const rad = (deg: number) => (deg * Math.PI) / 180;

/** 평면 다각형을 바닥에 눕힌 도형으로. -90° 눕히면 Y가 -z가 되므로 y를 뒤집어 넣는다. */
export function flatGeometry(poly: Vec2[]) {
  const g = new THREE.ShapeGeometry(new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, -y))));
  g.rotateX(-Math.PI / 2);
  return g;
}
