import { OrbitControls } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { bounds, eyeHeight, verticalFov } from "../lib/geometry";
import { chaseDistance, moveAvatar, obstaclePolys, sightPolys, turnToward } from "../lib/movement";
import type { Vec2 } from "../lib/types";
import { avatar, useStore } from "../store/useStore";
import { keys } from "../ui/useKeyboard";

const WALK = 1.3, RUN = 2.4; // m/s
export const HUMAN_FOV = 65, LISTING_FOV = 95, CHASE_FOV = 80; // 수평 화각
const BODY_TURN = 6; // 3인칭에서 몸이 도는 빠르기. 몸이 먼저 돌고 카메라가 뒤따른다
const LOOK_TURN = { third: THREE.MathUtils.degToRad(100), first: THREE.MathUtils.degToRad(45) }; // 시선이 걷는 쪽으로 도는 최고 속도(rad/s). 1인칭은 어지럽지 않게 느리게
const CHASE = 2.3, SHOULDER = 0.38; // 3인칭 카메라가 캐릭터 뒤로 떨어진 거리와 어깨 옆으로 비킨 거리(m)

/** 둘 중 하나라도 누르고 있으면 1 */
const held = (a: string, b: string) => Number(keys.has(a) || keys.has(b));

export function Player() {
  const scene = useStore((s) => s.scene), view = useStore((s) => s.view), wide = useStore((s) => s.wideLens);
  const grabbing = useStore((s) => !!s.carried || !!s.hoveredId);
  const version = useStore((s) => s.sceneVersion);
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera;
  const aspect = useThree((s) => s.size.width / s.size.height);
  const body = useRef<THREE.Group>(null);
  const polys = useMemo(() => obstaclePolys(scene), [scene]), sight = useMemo(() => sightPolys(scene), [scene]);
  const chase = useRef(CHASE), turned = useRef(0); // turned: 이동 키를 누른 뒤 시선이 돌아간 각도
  const b = bounds(scene), cx = (b.minX + b.maxX) / 2, cz = (b.minY + b.maxY) / 2;
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);

  useEffect(() => {
    camera.fov = view === "orbit" ? 38 : verticalFov(view === "third" ? CHASE_FOV : wide ? LISTING_FOV : HUMAN_FOV, aspect);
    camera.near = view === "orbit" ? 0.5 : 0.05; // 조감도에서 깊이 정밀도를 확보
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
    const f = held("KeyW", "ArrowUp") - held("KeyS", "ArrowDown"), r = held("KeyD", "ArrowRight") - held("KeyA", "ArrowLeft");
    let yaw = avatar.heading;
    if (view === "orbit") yaw = Math.atan2(camera.position.x - cx, camera.position.z - cz); // 화면 위쪽 = 앞
    const n = Math.hypot(f, r);
    if (view === "orbit" || !n) turned.current = 0;
    yaw -= turned.current; // 키를 누르는 동안은 누르기 시작했을 때 보던 쪽이 기준. 그러지 않으면 제자리에서 계속 돈다
    const speed = keys.has("ShiftLeft") ? RUN : WALK;
    const d: Vec2 = n
      ? [((-Math.sin(yaw) * f + Math.cos(yaw) * r) / n) * speed * step, ((-Math.cos(yaw) * f - Math.sin(yaw) * r) / n) * speed * step]
      : [0, 0];
    avatar.moving = n > 0;
    avatar.pos = moveAvatar(scene, polys, avatar.pos, d);
    if (n) {
      // 어느 시점에서나 걷는 쪽으로 돈다. 3인칭·1인칭은 카메라도 함께
      const go = Math.atan2(-d[0], -d[1]);
      if (view === "orbit") avatar.heading = avatar.facing = go;
      else {
        turned.current = turnToward(turned.current, go - yaw, step, 5, LOOK_TURN[view]);
        avatar.heading = yaw + turned.current;
        avatar.facing = turnToward(avatar.facing, go, step, BODY_TURN);
      }
    }
    if (view === "first") avatar.facing = avatar.heading;
    if (view === "first") {
      camera.rotation.order = "YXZ";
      camera.position.set(avatar.pos[0], eyeHeight(scene.avatar.height), avatar.pos[1]);
      camera.rotation.set(avatar.pitch, avatar.heading, 0);
    }
    let hidden = view === "first";
    if (view === "third") {
      // 어깨 뒤에서 따라가되, 벽이나 큰 가구가 사이에 끼면 그 앞까지 당긴다. 당길 때는 바로, 물러날 때는 천천히
      const sin = Math.sin(avatar.heading), cos = Math.cos(avatar.heading), pitch = Math.max(-1.1, Math.min(0.5, avatar.pitch - 0.2));
      const side = chaseDistance(sight, avatar.pos, [cos, -sin], SHOULDER), pivot: Vec2 = [avatar.pos[0] + cos * side, avatar.pos[1] - sin * side];
      const flat = Math.cos(pitch), free = chaseDistance(sight, pivot, [sin, cos], CHASE * flat) / flat;
      chase.current = free < chase.current ? free : THREE.MathUtils.damp(chase.current, free, 4, step);
      const y = eyeHeight(scene.avatar.height) + 0.08 - Math.sin(pitch) * chase.current;
      camera.rotation.order = "YXZ";
      camera.position.set(pivot[0] + sin * flat * chase.current, Math.max(0.25, Math.min(scene.ceiling_height.value - 0.12, y)), pivot[1] + cos * flat * chase.current);
      camera.rotation.set(pitch, avatar.heading, 0);
      hidden = chase.current < 0.55; // 너무 가까우면 뒤통수가 화면을 가린다
    }
    if (body.current) {
      body.current.visible = !hidden;
      body.current.position.set(avatar.pos[0], 0, avatar.pos[1]);
      body.current.rotation.y = avatar.facing;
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
      <group ref={body}>
        <mesh position={[0, 0.03, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[R - 0.025, R, 40]} />
          <meshBasicMaterial color="#1d2b36" />
        </mesh>
        <Figure h={h} R={R} />
      </group>
    </>
  );
}

/** 어깨너비가 충돌 판정과 같은(2R) 사람 모양. 걸으면 팔다리를 흔든다. 앞은 -z */
function Figure({ h, R }: { h: number; R: number }) {
  const limbs = useRef<(THREE.Group | null)[]>([]), phase = useRef(0), swing = useRef(0);
  useFrame((_, dt) => {
    const step = Math.min(dt, 0.05);
    phase.current += step * (keys.has("ShiftLeft") ? 13 : 8.5);
    swing.current = THREE.MathUtils.damp(swing.current, avatar.moving ? 0.55 : 0, 10, step);
    limbs.current.forEach((g, i) => { if (g) g.rotation.x = Math.sin(phase.current) * swing.current * (i % 3 === 0 ? 1 : -1); }); // 왼다리·오른팔이 함께 나간다
  });
  const leg = h * 0.47, arm = h * 0.33, shoulder = h * 0.8, thin = R * 0.2;
  const limb = (i: number, at: [number, number, number], length: number, r: number, color: string, tip: string, foot: boolean) => (
    <group ref={(g) => { limbs.current[i] = g; }} position={at}>
      <mesh position={[0, -length / 2, 0]} castShadow><capsuleGeometry args={[r, length - 2 * r, 6, 12]} /><meshStandardMaterial color={color} roughness={0.85} /></mesh>
      {foot ? <mesh position={[0, -length + 0.035, -0.04]} castShadow><boxGeometry args={[r * 1.9, 0.07, 0.23]} /><meshStandardMaterial color={tip} /></mesh>
        : <mesh position={[0, -length, 0]} castShadow><sphereGeometry args={[r * 1.05, 12, 10]} /><meshStandardMaterial color={tip} /></mesh>}
    </group>
  );
  return (
    <>
      {limb(0, [-R * 0.36, leg, 0], leg, R * 0.27, "#2f4150", "#f3f1ec", true)}
      {limb(1, [R * 0.36, leg, 0], leg, R * 0.27, "#2f4150", "#f3f1ec", true)}
      {limb(2, [-R + thin, shoulder, 0], arm, thin, "#d65a3d", "#f0c9a6", false)}
      {limb(3, [R - thin, shoulder, 0], arm, thin, "#d65a3d", "#f0c9a6", false)}
      <mesh position={[0, h * 0.645, 0]} scale={[1, 1, 0.62]} castShadow><capsuleGeometry args={[R * 0.64, h * 0.35 - R * 1.0, 8, 20]} /><meshStandardMaterial color="#e2674a" roughness={0.85} /></mesh>
      <mesh position={[0, h * 0.85, 0]} castShadow><cylinderGeometry args={[h * 0.028, h * 0.032, h * 0.06, 12]} /><meshStandardMaterial color="#f0c9a6" /></mesh>
      <mesh position={[0, h * 0.93, 0]} scale={[0.86, 1, 0.94]} castShadow><sphereGeometry args={[h * 0.068, 24, 18]} /><meshStandardMaterial color="#f0c9a6" /></mesh>
      <mesh position={[0, h * 0.94, h * 0.012]} rotation={[0.45, 0, 0]} scale={[0.93, 0.9, 0.98]} castShadow><sphereGeometry args={[h * 0.073, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.56]} /><meshStandardMaterial color="#33261f" roughness={0.9} /></mesh>
    </>
  );
}
