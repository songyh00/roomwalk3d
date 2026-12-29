import { Edges } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";
import { clearancePoly, doorSector, furniturePoly } from "../lib/geometry";
import type { Furniture, Level, Scene, Vec2 } from "../lib/types";
import { flatGeometry, rad } from "./coords";

export const LEVEL_COLOR: Record<Level, string> = { ok: "#12805c", warning: "#e08a00", blocked: "#d92d20" };

type V3 = [number, number, number];
function Box({ s, p, c }: { s: V3; p: V3; c: string }) {
  return (
    <mesh position={p} castShadow receiveShadow>
      <boxGeometry args={s} />
      <meshStandardMaterial color={c} roughness={0.75} />
    </mesh>
  );
}

/** 로컬 좌표: x=좌우, z=앞(+). 바깥 크기는 항상 size와 일치한다. */
function Parts({ f }: { f: Furniture }) {
  const { w, d, h } = f.size, front = d / 2;
  switch (f.type) {
    case "bed_single":
    case "bed_super_single":
      return (
        <>
          <Box s={[w, 0.22, d]} p={[0, 0.11, 0]} c="#a47a52" />
          <Box s={[w - 0.04, h - 0.22, d - 0.04]} p={[0, 0.22 + (h - 0.22) / 2, 0]} c="#f2f0ea" />
          <Box s={[w - 0.03, 0.05, d * 0.62]} p={[0, h, d * 0.18]} c="#5f86a3" />
          <Box s={[w * 0.6, 0.1, 0.34]} p={[0, h + 0.04, -front + 0.27]} c="#ffffff" />
        </>
      );
    case "desk_chair": {
      const legs = [-1, 1].flatMap((x) => [-1, 1].map((z) => [x * (w / 2 - 0.03), z * (d / 2 - 0.03)]));
      return (
        <>
          <Box s={[w, 0.04, d]} p={[0, h - 0.02, 0]} c="#c79b67" />
          {legs.map(([x, z], i) => <Box key={i} s={[0.05, h - 0.04, 0.05]} p={[x, (h - 0.04) / 2, z]} c="#39434a" />)}
          <Box s={[0.44, 0.06, 0.42]} p={[0, 0.45, front - 0.22]} c="#48606e" />
          <Box s={[0.42, 0.42, 0.04]} p={[0, 0.72, front - 0.02]} c="#48606e" />
          <Box s={[0.06, 0.42, 0.06]} p={[0, 0.21, front - 0.22]} c="#39434a" />
        </>
      );
    }
    case "wardrobe_2door":
      return (
        <>
          <Box s={[w, h, d - 0.02]} p={[0, h / 2, -0.01]} c="#d9cfbf" />
          {[-1, 1].map((x) => <Box key={x} s={[w / 2 - 0.01, h - 0.06, 0.02]} p={[(x * w) / 4, h / 2 + 0.02, front - 0.01]} c="#ede6da" />)}
          {[-1, 1].map((x) => <Box key={x} s={[0.02, 0.3, 0.03]} p={[x * 0.04, h * 0.5, front]} c="#4a4a4a" />)}
        </>
      );
    case "fridge":
      return (
        <>
          <Box s={[w, h, d - 0.03]} p={[0, h / 2, -0.015]} c="#b8c0c4" />
          <Box s={[w - 0.01, h * 0.64, 0.03]} p={[0, h * 0.33, front - 0.015]} c="#dde2e4" />
          <Box s={[w - 0.01, h * 0.32, 0.03]} p={[0, h * 0.83, front - 0.015]} c="#dde2e4" />
          <Box s={[0.025, h * 0.26, 0.03]} p={[-w / 2 + 0.05, h * 0.5, front]} c="#59646a" />
        </>
      );
    case "washer_drum":
      return (
        <>
          <Box s={[w, h, d - 0.02]} p={[0, h / 2, -0.01]} c="#eef0f1" />
          <mesh position={[0, h * 0.45, front - 0.02]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[w * 0.33, w * 0.33, 0.04, 32]} />
            <meshStandardMaterial color="#3a464d" roughness={0.3} />
          </mesh>
          <Box s={[w - 0.04, 0.09, 0.02]} p={[0, h - 0.07, front - 0.01]} c="#aab4b9" />
        </>
      );
    case "hanger":
      return (
        <>
          {[-1, 1].map((x) => <Box key={x} s={[0.04, h, 0.04]} p={[x * (w / 2 - 0.02), h / 2, 0]} c="#39434a" />)}
          {[-1, 1].map((x) => <Box key={x} s={[0.04, 0.04, d]} p={[x * (w / 2 - 0.02), 0.02, 0]} c="#39434a" />)}
          <Box s={[w, 0.04, 0.04]} p={[0, h - 0.02, 0]} c="#39434a" />
          <Box s={[w - 0.08, 0.04, d]} p={[0, 0.22, 0]} c="#c79b67" />
          {["#7a3b46", "#d8d2c4", "#48606e", "#8b9a7b", "#2f3b43"].map((c, i) => (
            <Box key={c} s={[(w - 0.2) / 6, h * 0.5, d * 0.85]} p={[(i / 4 - 0.5) * (w - 0.3), h * 0.68, 0]} c={c} />
          ))}
        </>
      );
    case "kitchen_sink":
      return (
        <>
          <Box s={[w, h - 0.04, d - 0.02]} p={[0, (h - 0.04) / 2, -0.01]} c="#e6e2d8" />
          <Box s={[w, 0.04, d]} p={[0, h - 0.02, 0]} c="#8d9599" />
          <Box s={[w * 0.36, 0.01, d * 0.6]} p={[-w * 0.24, h + 0.002, 0]} c="#5d666b" />
          <Box s={[w * 0.3, 0.02, d * 0.7]} p={[w * 0.27, h + 0.005, 0]} c="#23292d" />
        </>
      );
    case "toilet":
      return (
        <>
          <Box s={[w, h, d * 0.28]} p={[0, h / 2, -d * 0.36]} c="#ffffff" />
          <Box s={[w * 0.9, 0.4, d * 0.72]} p={[0, 0.2, d * 0.14]} c="#f7f8f8" />
        </>
      );
  }
}

interface Props { f: Furniture; level: Level; active?: boolean; hovered?: boolean; invalid?: boolean; instant?: boolean }

export function FurnitureMesh({ f, level, active, hovered, invalid, instant }: Props) {
  const ref = useRef<THREE.Group>(null);
  const start = useRef({ p: [f.center[0], 0, f.center[1]] as V3, r: [0, -rad(f.yaw), 0] as V3 }).current;
  // 추천안을 적용할 때 가구가 미끄러지듯 이동한다. 들고 있는 블록은 즉시 따라온다.
  useFrame((_, delta) => {
    const g = ref.current;
    if (!g) return;
    const k = instant ? 1 : 1 - Math.exp(-7 * Math.min(delta, 0.05));
    g.position.x += (f.center[0] - g.position.x) * k;
    g.position.z += (f.center[1] - g.position.z) * k;
    const d = -rad(f.yaw) - g.rotation.y;
    g.rotation.y += Math.atan2(Math.sin(d), Math.cos(d)) * k;
  });
  const { w, d, h } = f.size;
  const outline = invalid ? LEVEL_COLOR.blocked : level !== "ok" ? LEVEL_COLOR[level] : active ? LEVEL_COLOR.ok : hovered ? "#1d2b36" : null;
  return (
    <group ref={ref} position={start.p} rotation={start.r} userData={{ furnitureId: f.id }}>
      <group scale={[f.mirrored ? -1 : 1, 1, 1]}><Parts f={f} /></group>
      {/* 투명 상자는 마우스 판정과 테두리를 맡는다 */}
      <mesh position={[0, h / 2, 0]}>
        <boxGeometry args={[w + 0.01, h + 0.01, d + 0.01]} />
        <meshBasicMaterial color={LEVEL_COLOR.blocked} transparent opacity={invalid ? 0.35 : 0} depthWrite={false} />
        {outline && <Edges key={`${outline}-${w}-${d}`} color={outline} lineWidth={level === "blocked" || invalid ? 4 : 2.5} />}
      </mesh>
    </group>
  );
}

function Zone({ poly, color, opacity, y }: { poly: Vec2[]; color: string; opacity: number; y: number }) {
  const key = JSON.stringify(poly);
  const g = useMemo(() => flatGeometry(poly), [key]);
  return (
    <mesh geometry={g} position={[0, y, 0]} renderOrder={2}>
      <meshBasicMaterial color={color} transparent opacity={opacity} side={THREE.DoubleSide} depthWrite={false} />
    </mesh>
  );
}

/** 문 부채꼴과 의자·앞 공간. 문제가 있는 것은 항상, 정상인 것은 들고 있거나 선택했을 때만 보여준다. */
export function Zones({ scene, activeId, levelOf }: { scene: Scene; activeId: string | null; levelOf: (source: string, clearance?: string) => Level }) {
  return (
    <>
      {scene.openings.map((o) => {
        const poly = o.is_entrance ? null : doorSector(scene, o), level = levelOf(o.id);
        return poly && <Zone key={o.id} poly={poly} color={LEVEL_COLOR[level]} opacity={level === "ok" ? 0.14 : 0.6} y={0.02} />;
      })}
      {scene.furniture.flatMap((f) =>
        f.clearances.map((c, i) => {
          const level = levelOf(f.id, c.id);
          if (level === "ok" && f.id !== activeId) return null;
          return <Zone key={`${f.id}-${c.id}`} poly={clearancePoly(f, c)} color={LEVEL_COLOR[level]} opacity={level === "ok" ? 0.22 : 0.55} y={0.024 + i * 0.003} />;
        }),
      )}
    </>
  );
}

/** 추천안에서 옮겨진 가구의 원래 자리 */
export function Traces({ before, after }: { before: Furniture[]; after: Furniture[] }) {
  return (
    <>
      {before.map((f) => {
        const g = after.find((g) => g.id === f.id);
        if (!g || (g.center[0] === f.center[0] && g.center[1] === f.center[1] && g.yaw === f.yaw)) return null;
        return <Zone key={f.id} poly={furniturePoly(f)} color="#1d2b36" opacity={0.28} y={0.018} />;
      })}
    </>
  );
}
