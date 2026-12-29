import { useEffect, useMemo } from "react";
import * as THREE from "three";
import { CELL, type GridResult } from "../lib/types";

const RGBA: Record<number, [number, number, number, number]> = {
  [CELL.outside]: [0, 0, 0, 0],
  [CELL.narrow]: [120, 110, 100, 70],
  [CELL.isolated]: [224, 138, 0, 170],
  [CELL.reachable]: [24, 168, 112, 135],
};

export function Heatmap({ grid }: { grid: GridResult }) {
  const { cols, rows, cell, origin } = grid;
  const texture = useMemo(() => {
    const t = new THREE.DataTexture(new Uint8Array(cols * rows * 4), cols, rows);
    t.colorSpace = THREE.SRGBColorSpace;
    t.magFilter = THREE.NearestFilter;
    t.minFilter = THREE.LinearFilter;
    return t;
  }, [cols, rows]);
  useEffect(() => () => texture.dispose(), [texture]);
  useEffect(() => {
    const px = texture.image.data as Uint8Array;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) px.set(RGBA[grid.cells[r * cols + c]], ((rows - 1 - r) * cols + c) * 4); // 텍스처는 아래 행부터
    texture.needsUpdate = true;
  }, [grid, texture]);
  return (
    <mesh position={[origin[0] + (cols * cell) / 2, 0.01, origin[1] + (rows * cell) / 2]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={1}>
      <planeGeometry args={[cols * cell, rows * cell]} />
      <meshBasicMaterial map={texture} transparent depthWrite={false} toneMapped={false} />
    </mesh>
  );
}
