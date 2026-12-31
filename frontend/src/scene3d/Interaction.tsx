import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { Vec2 } from "../lib/types";
import { avatar, useStore } from "../store/useStore";

const FLOOR = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const DRAG_PX = 5, REACH = 4;

/**
 * 조감도: 클릭=선택, 드래그=옮기기, 핫바에서 고른 블록은 클릭으로 놓기.
 * 1인칭과 3인칭: 화면 중앙 조준점 기준으로 클릭=집기/놓기.
 */
export function Interaction() {
  const { gl, camera, scene: root } = useThree();
  const pointer = useRef(new THREE.Vector2(0, 0));
  const ray = useRef(new THREE.Raycaster());
  const press = useRef<{ x: number; y: number; id: string | null; dragging: boolean; look: boolean } | null>(null);

  const aim = () => {
    ray.current.setFromCamera(useStore.getState().view !== "orbit" ? new THREE.Vector2(0, 0) : pointer.current, camera);
  };
  const floorPoint = (): Vec2 | null => {
    aim();
    const hit = ray.current.ray.intersectPlane(FLOOR, new THREE.Vector3());
    if (useStore.getState().view === "orbit") return hit && [hit.x, hit.z];
    if (hit && Math.hypot(hit.x - avatar.pos[0], hit.z - avatar.pos[1]) < REACH) return [hit.x, hit.z];
    // 수평에 가깝게 보고 있으면 손이 닿는 거리 앞에 둔다
    return [avatar.pos[0] - Math.sin(avatar.heading) * 2.2, avatar.pos[1] - Math.cos(avatar.heading) * 2.2];
  };
  const furnitureUnder = (): string | null => {
    aim();
    const groups: THREE.Object3D[] = [];
    root.traverse((o) => { if (o.userData.furnitureId) groups.push(o); });
    let o: THREE.Object3D | null = ray.current.intersectObjects(groups, true)[0]?.object ?? null;
    while (o && !o.userData.furnitureId) o = o.parent;
    return o?.userData.furnitureId ?? null;
  };
  const pickUp = (id: string) => {
    const f = useStore.getState().scene.furniture.find((f) => f.id === id), p = floorPoint();
    if (f?.fixed) return useStore.getState().say("기존 옵션은 옮길 수 없습니다");
    if (f && p) useStore.getState().pickUp(id, [f.center[0] - p[0], f.center[1] - p[1]]);
  };

  useFrame(() => {
    const s = useStore.getState();
    if (s.carried) { const p = floorPoint(); if (p) s.moveCarried(p); }
    else if (!press.current) s.hover(furnitureUnder());
  });

  useEffect(() => {
    const el = gl.domElement;
    const track = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      pointer.current.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    };
    const move = (e: PointerEvent) => {
      const s = useStore.getState(), p = press.current;
      if (s.view !== "orbit") {
        const locked = document.pointerLockElement === el;
        if (locked || p?.look) {
          avatar.heading -= e.movementX * 0.0024;
          avatar.pitch = Math.max(-1.45, Math.min(1.45, avatar.pitch - e.movementY * 0.0024));
        }
        return;
      }
      if (p?.id && !p.dragging && Math.hypot(e.clientX - p.x, e.clientY - p.y) > DRAG_PX) {
        pickUp(p.id); // 누른 지점 기준으로 집은 뒤 포인터를 옮긴다
        p.dragging = !!useStore.getState().carried;
        if (!p.dragging) p.id = null;
      }
      track(e);
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const s = useStore.getState();
      if (s.view !== "orbit") {
        if (document.pointerLockElement !== el) {
          press.current = { x: e.clientX, y: e.clientY, id: null, dragging: false, look: true };
          // 포인터 잠금이 막힌 환경에서는 드래그로 둘러본다
          try { void Promise.resolve(el.requestPointerLock()).catch(() => {}); } catch { /* 미지원 */ }
          return;
        }
        if (s.carried) s.drop();
        else { const id = furnitureUnder(); if (id) pickUp(id); }
        return;
      }
      track(e);
      if (s.carried) { const p = floorPoint(); if (p) s.moveCarried(p); useStore.getState().drop(); return; }
      press.current = { x: e.clientX, y: e.clientY, id: furnitureUnder(), dragging: false, look: false };
    };
    const up = (e: PointerEvent) => {
      const p = press.current, s = useStore.getState();
      if (e.button !== 0 || !p) return;
      press.current = null;
      if (p.look) return;
      if (p.dragging) { if (s.carried && !s.drop()) s.cancel(); } // 놓을 수 없는 자리면 원위치
      else if (Math.hypot(e.clientX - p.x, e.clientY - p.y) <= DRAG_PX) s.select(p.id);
    };
    // 조감도에서는 마우스가 보여야 한다. 잠금은 늦게 걸리기도 하므로 시점이 바뀔 때와 잠길 때 모두 확인한다
    const release = () => {
      if (useStore.getState().view !== "orbit") return;
      if (press.current?.look) press.current = null;
      if (document.pointerLockElement === el) document.exitPointerLock();
    };
    const unsubscribe = useStore.subscribe((s, was) => { if (s.view !== was.view) release(); });
    document.addEventListener("pointerlockchange", release);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    return () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up);
      document.removeEventListener("pointerlockchange", release);
      unsubscribe();
      if (document.pointerLockElement === el) document.exitPointerLock();
    };
  }, [gl, camera]);
  return null;
}
