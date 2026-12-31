import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";
import { add, bounds, inAnyRoom, wallFrame, wallPieces } from "../lib/geometry";
import type { Opening, Scene, Vec2, Wall } from "../lib/types";
import { avatar, useStore } from "../store/useStore";
import { flatGeometry, rad } from "./coords";

const FLOOR: Record<string, string> = { bathroom: "#c3ced3", entrance: "#b9b5ad", balcony: "#c9ccc6" };

/** 조감도에서는 카메라를 가리는 바깥벽을 낮추고, 1인칭과 3인칭에서는 원래 높이로 보여준다 */
function WallMesh({ scene, wall }: { scene: Scene; wall: Wall }) {
  const ref = useRef<THREE.Group>(null);
  const { u, left, length } = wallFrame(wall);
  const mid = add(wall.start, u, length / 2);
  const outward = useMemo(() => {
    const L = inAnyRoom(scene, add(mid, left, wall.thickness)), R = inAnyRoom(scene, add(mid, left, -wall.thickness));
    return L === R ? null : L ? -1 : 1;
  }, [scene, wall]);
  const pieces = useMemo(() => wallPieces(scene).filter((p) => p.wall.id === wall.id), [scene, wall]);

  useFrame(({ camera }, dt) => {
    if (!ref.current) return;
    let k = 1;
    if (useStore.getState().view === "orbit") {
      if (outward === null) k = 0.45;
      else {
        const side = ((camera.position.x - mid[0]) * left[0] + (camera.position.z - mid[1]) * left[1]) * outward;
        k = side > 0 ? 0.05 : 1;
      }
    }
    ref.current.scale.y = THREE.MathUtils.damp(ref.current.scale.y, k, 10, Math.min(dt, 0.05));
  });

  return (
    <group ref={ref}>
      {pieces.map((p, i) => {
        // 벽 끝은 반 두께만큼 늘려 모서리의 빈틈을 메운다
        const a = p.from === 0 ? -wall.thickness / 2 : p.from, b = p.to >= length ? length + wall.thickness / 2 : p.to;
        const c = add(wall.start, u, (a + b) / 2);
        return (
          <mesh key={i} position={[c[0], (p.bottom + p.top) / 2, c[1]]} rotation={[0, -Math.atan2(u[1], u[0]), 0]} castShadow receiveShadow>
            <boxGeometry args={[b - a, p.top - p.bottom, wall.thickness]} />
            <meshStandardMaterial color="#f3f1ec" roughness={0.95} />
          </mesh>
        );
      })}
      {scene.openings.filter((o) => o.wall_id === wall.id).map((o) => <OpeningMesh key={o.id} wall={wall} o={o} />)}
    </group>
  );
}

function OpeningMesh({ wall, o }: { wall: Wall; o: Opening }) {
  const { u } = wallFrame(wall);
  const angle = -Math.atan2(u[1], u[0]);
  const c = add(wall.start, u, o.offset + o.width / 2);
  if (o.type === "window")
    return (
      <mesh position={[c[0], (o.sill_height ?? 0) + o.height / 2, c[1]]} rotation={[0, angle, 0]}>
        <boxGeometry args={[o.width, o.height, 0.03]} />
        <meshStandardMaterial color="#9cc9de" transparent opacity={0.45} roughness={0.1} />
      </mesh>
    );
  if (o.type !== "hinged_door") return null;
  const { left } = wallFrame(wall), atStart = o.hinge === "start";
  const side = o.swing_side === "left" ? 1 : -1;
  const h = add(add(wall.start, u, atStart ? o.offset : o.offset + o.width), left, (side * wall.thickness) / 2);
  const dir = atStart ? 1 : -1;
  const turn = o.is_entrance ? 0 : rad(o.max_angle ?? 90) * side * dir;
  return <DoorLeaf o={o} hinge={h} center={c} angle={angle} turn={turn} dir={dir} />;
}

/** 실내 문은 아바타가 다가오면 열린다. 동선 분석은 항상 열 수 있다고 가정한다. */
function DoorLeaf({ o, hinge: h, center: c, angle, turn, dir }: { o: Opening; hinge: Vec2; center: Vec2; angle: number; turn: number; dir: number }) {
  const ref = useRef<THREE.Group>(null);
  useFrame((_, dt) => {
    if (!ref.current) return;
    const near = Math.hypot(avatar.pos[0] - c[0], avatar.pos[1] - c[1]) < 0.85;
    ref.current.rotation.y = THREE.MathUtils.damp(ref.current.rotation.y, angle + (near ? turn : 0), 8, Math.min(dt, 0.05));
  });
  return (
    <group ref={ref} position={[h[0], 0, h[1]]}>
      <mesh position={[(dir * o.width) / 2, o.height / 2, 0]} castShadow>
        <boxGeometry args={[o.width, o.height, 0.04]} />
        <meshStandardMaterial color={o.is_entrance ? "#5d6b73" : "#c9b08c"} roughness={0.7} />
      </mesh>
      <mesh position={[dir * (o.width - 0.07), 1, 0]}>
        <boxGeometry args={[0.04, 0.12, 0.12]} />
        <meshStandardMaterial color="#2b3236" metalness={0.6} roughness={0.4} />
      </mesh>
    </group>
  );
}

export function Room({ scene }: { scene: Scene }) {
  const view = useStore((s) => s.view);
  const floors = useMemo(() => scene.rooms.map((r) => ({ r, g: flatGeometry(r.polygon) })), [scene.rooms]);
  const b = bounds(scene);
  return (
    <>
      <mesh position={[(b.minX + b.maxX) / 2, -0.012, (b.minY + b.maxY) / 2]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[b.maxX - b.minX, b.maxY - b.minY]} />
        <meshStandardMaterial color="#a89c8a" />
      </mesh>
      {floors.map(({ r, g }) => (
        <mesh key={r.id} geometry={g} receiveShadow>
          <meshStandardMaterial color={FLOOR[r.type] ?? "#dcc7a5"} roughness={0.85} />
        </mesh>
      ))}
      {scene.walls.map((w) => <WallMesh key={w.id} scene={scene} wall={w} />)}
      {view !== "orbit" && (
        <mesh position={[(b.minX + b.maxX) / 2, scene.ceiling_height.value, (b.minY + b.maxY) / 2]} rotation={[Math.PI / 2, 0, 0]}>
          <planeGeometry args={[b.maxX - b.minX, b.maxY - b.minY]} />
          <meshStandardMaterial color="#fbfaf7" emissive="#fbfaf7" emissiveIntensity={0.25} />
        </mesh>
      )}
    </>
  );
}
