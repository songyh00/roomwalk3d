import { OrbitControls } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { bounds, eyeHeight, verticalFov } from "../lib/geometry";
import { moveAvatar, obstaclePolys } from "../lib/movement";
import type { Vec2 } from "../lib/types";
import { avatar, useStore } from "../store/useStore";
import { keys } from "../ui/useKeyboard";

const WALK = 1.3, RUN = 2.4; // m/s
export const HUMAN_FOV = 65, LISTING_FOV = 95; // 수평 화각

export function Player() {
  const scene = useStore((s) => s.scene), view = useStore((s) => s.view), wide = useStore((s) => s.wideLens);
  const grabbing = useStore((s) => !!s.carried || !!s.hoveredId);
  const version = useStore((s) => s.sceneVersion);
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera;
  const aspect = useThree((s) => s.size.width / s.size.height);
  const body = useRef<THREE.Group>(null);
  const polys = useMemo(() => obstaclePolys(scene), [scene]);
  const b = bounds(scene), cx = (b.minX + b.maxX) / 2, cz = (b.minY + b.maxY) / 2;
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);

  useEffect(() => {
    camera.fov = view === "first" ? verticalFov(wide ? LISTING_FOV : HUMAN_FOV, aspect) : 38;
    camera.near = view === "first" ? 0.05 : 0.5; // 조감도에서 깊이 정밀도를 확보
    camera.updateProjectionMatrix();
  }, [camera, view, wide, aspect]);

  useEffect(() => {
    if (view !== "orbit") return;
    const k = Math.max(1, 1.25 / aspect); // 세로 화면이면 더 멀리서
    camera.rotation.order = "XYZ";
    camera.position.set(cx + span * 0.54 * k, span * 2.0 * k, cz + span * 1.25 * k);
  }, [view, version]);

  useFrame((_, dt) => {
    const step = Math.min(dt, 0.05);
    const f = Number(keys.has("KeyW")) - Number(keys.has("KeyS")), r = Number(keys.has("KeyD")) - Number(keys.has("KeyA"));
    let yaw = avatar.heading;
    if (view === "orbit") yaw = Math.atan2(camera.position.x - cx, camera.position.z - cz); // 화면 위쪽 = 앞
    const n = Math.hypot(f, r);
    const speed = keys.has("ShiftLeft") ? RUN : WALK;
    const d: Vec2 = n
      ? [((-Math.sin(yaw) * f + Math.cos(yaw) * r) / n) * speed * step, ((-Math.cos(yaw) * f - Math.sin(yaw) * r) / n) * speed * step]
      : [0, 0];
    avatar.moving = n > 0;
    avatar.pos = moveAvatar(scene, polys, avatar.pos, d);
    if (view === "orbit" && n) avatar.heading = Math.atan2(-d[0], -d[1]);
    if (view === "first") {
      camera.rotation.order = "YXZ";
      camera.position.set(avatar.pos[0], eyeHeight(scene.avatar.height), avatar.pos[1]);
      camera.rotation.set(avatar.pitch, avatar.heading, 0);
    }
    if (body.current) {
      body.current.position.set(avatar.pos[0], 0, avatar.pos[1]);
      body.current.rotation.y = avatar.heading;
    }
  });

  const h = scene.avatar.height, R = scene.avatar.body_radius;
  return (
    <>
      {view === "orbit" && (
        <OrbitControls
          makeDefault target={[cx - 0.4, 0, cz + 0.45]} maxPolarAngle={1.35} minDistance={2} maxDistance={span * 5}
          // 가구 위나 블록을 든 상태의 왼쪽 드래그는 가구 이동에 쓴다. 회전은 항상 오른쪽 드래그로 가능
          mouseButtons={{ LEFT: (grabbing ? null : THREE.MOUSE.ROTATE) as THREE.MOUSE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }}
        />
      )}
      <group ref={body} visible={view === "orbit"}>
        <mesh position={[0, 0.03, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[R - 0.025, R, 40]} />
          <meshBasicMaterial color="#1d2b36" />
        </mesh>
        <mesh position={[0, h * 0.24, 0]} castShadow><cylinderGeometry args={[0.1, 0.08, h * 0.48, 16]} /><meshStandardMaterial color="#2f4150" /></mesh>
        <mesh position={[0, h * 0.66, 0]} scale={[1, 1, 0.6]} castShadow><cylinderGeometry args={[R * 0.95, R * 0.7, h * 0.36, 20]} /><meshStandardMaterial color="#e2674a" /></mesh>
        <mesh position={[0, h - h * 0.068, 0]} castShadow><sphereGeometry args={[h * 0.068, 20, 16]} /><meshStandardMaterial color="#f0c9a6" /></mesh>
        <mesh position={[0, h - h * 0.068, -h * 0.068]}><sphereGeometry args={[0.018, 8, 8]} /><meshStandardMaterial color="#1d2b36" /></mesh>
      </group>
    </>
  );
}
