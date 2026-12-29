import { Canvas } from "@react-three/fiber";
import { useMemo } from "react";
import { levelsById } from "../lib/analysis";
import { bounds } from "../lib/geometry";
import type { Level } from "../lib/types";
import { liveScene, useStore } from "../store/useStore";
import { FurnitureMesh, Traces, Zones } from "./FurnitureMesh";
import { Heatmap } from "./Heatmap";
import { Interaction } from "./Interaction";
import { Player } from "./Player";
import { Room } from "./Room";
import { RoomLabels } from "./RoomLabels";

export function World() {
  const { scene, carried, selectedId, hoveredId, analysis, showHeatmap, preview, view, sceneVersion } = useStore();
  const live = useMemo(() => liveScene({ scene, carried }), [scene, carried]);
  const shell = useMemo(() => scene, [scene.walls, scene.openings, scene.rooms, scene.ceiling_height]); // 가구만 바뀌면 벽을 다시 만들지 않는다
  const levels = useMemo(() => levelsById(analysis?.conflicts ?? []), [analysis]);
  const levelOf = (source: string, clearance?: string): Level => {
    const hits = analysis?.conflicts.filter((c) => c.source_id === source && c.clearance_id === clearance && (c.type === "clearance" || c.type === "door_swing")) ?? [];
    return hits.some((c) => c.level === "blocked") ? "blocked" : hits.length ? "warning" : "ok";
  };
  const b = bounds(scene), cx = (b.minX + b.maxX) / 2, cz = (b.minY + b.maxY) / 2;
  const activeId = carried?.item.id ?? selectedId;

  return (
    <Canvas shadows="percentage" dpr={[1, 2]} camera={{ fov: 38, near: 0.05, far: 100, position: [cx + 3, 8, cz + 5] }}>
      <color attach="background" args={["#d5dee2"]} />
      <hemisphereLight args={["#ffffff", "#c8bda9", 1.7]} />
      <directionalLight
        position={[cx - 3, 9, cz - 2]} intensity={1.9} castShadow shadow-mapSize={[2048, 2048]} shadow-bias={-0.0004} shadow-normalBias={0.02}
        shadow-camera-left={-7} shadow-camera-right={7} shadow-camera-top={7} shadow-camera-bottom={-7}
      />
      <Room scene={shell} />
      {showHeatmap && analysis && <Heatmap grid={analysis.grid} />}
      <Zones scene={live} activeId={activeId} levelOf={levelOf} />
      {live.furniture.map((f) => (
        <FurnitureMesh
          key={`${sceneVersion}-${f.id}`} f={f} instant={carried?.item.id === f.id} level={levels[f.id] ?? "ok"} active={f.id === activeId} hovered={f.id === hoveredId}
          invalid={carried?.item.id === f.id && !carried.valid}
        />
      ))}
      {preview && <Traces before={preview.original} after={scene.furniture} />}
      {view === "orbit" && scene.rooms.length > 1 && <RoomLabels rooms={scene.rooms} />}
      <Player />
      <Interaction />
    </Canvas>
  );
}
