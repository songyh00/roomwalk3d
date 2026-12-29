import { useEffect, useMemo } from "react";
import * as THREE from "three";
import type { Room } from "../lib/types";

/** 캔버스에 그린 글자를 스프라이트로 띄운다. 폰트 파일을 내려받지 않으므로 오프라인에서도 보인다. */
function Label({ room }: { room: Room }) {
  const texture = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 72;
    const g = c.getContext("2d")!;
    g.fillStyle = "rgba(255,255,255,0.86)";
    g.beginPath(); g.roundRect(4, 4, 248, 64, 14); g.fill();
    g.fillStyle = "#1d2b36"; g.textAlign = "center"; g.textBaseline = "middle";
    g.font = '700 38px Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif';
    g.fillText(room.name, 128, 38, 232);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }, [room.name]);
  useEffect(() => () => texture.dispose(), [texture]);
  const xs = room.polygon.map((p) => p[0]), ys = room.polygon.map((p) => p[1]);
  return (
    <sprite position={[(Math.min(...xs) + Math.max(...xs)) / 2, 0.15, (Math.min(...ys) + Math.max(...ys)) / 2]} scale={[0.85, 0.24, 1]} renderOrder={5} raycast={() => null}>
      <spriteMaterial map={texture} transparent depthTest={false} toneMapped={false} />
    </sprite>
  );
}
export const RoomLabels = ({ rooms }: { rooms: Room[] }) => <>{rooms.map((r) => <Label key={r.id} room={r} />)}</>;
