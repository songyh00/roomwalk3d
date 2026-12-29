// shared/scene.schema.json 과 1:1로 대응한다. 스키마를 바꾸면 여기도 함께 바꿀 것.
export type Vec2 = [number, number];
export type Size = { w: number; d: number; h: number };
export type End = "start" | "end";

export interface Wall { id: string; start: Vec2; end: Vec2; thickness: number; confidence?: number }

export interface Opening {
  id: string;
  type: "hinged_door" | "sliding_door" | "passage" | "window";
  wall_id: string;
  offset: number;
  width: number;
  height: number;
  sill_height?: number;
  hinge?: End;
  swing_side?: "left" | "right";
  max_angle?: number;
  is_entrance?: boolean;
  confidence?: number;
}

export interface Room {
  id: string;
  name: string;
  type: "main" | "living" | "bedroom" | "bathroom" | "kitchen" | "entrance" | "balcony" | "other";
  polygon: Vec2[];
}

export interface Clearance {
  id: string;
  kind: "swing" | "pull" | "access";
  label: string;
  side: "front" | "back" | "left" | "right";
  span: Vec2;
  hinge?: End;
  max_angle?: number;
  depth?: number;
  required: boolean;
}

export type FurnitureType =
  | "bed_single" | "bed_super_single" | "desk_chair" | "wardrobe_2door" | "fridge"
  | "washer_drum" | "hanger" | "kitchen_sink" | "toilet";

export interface Furniture {
  id: string;
  type: FurnitureType;
  label: string;
  room_id: string;
  center: Vec2;
  yaw: number;
  size: Size;
  mirrored: boolean;
  /** 기존 옵션. 아무도 옮길 수 없다 */
  fixed: boolean;
  /** 자동 배치·수리만 옮기지 않는다 */
  locked: boolean;
  clearances: Clearance[];
  source: "user" | "manual" | "ai";
}

export interface Preset {
  type: FurnitureType;
  label: string;
  size: Size;
  locked: boolean;
  clearances: Clearance[];
}

export interface Scene {
  version: "1.2";
  name: string;
  scale: {
    m_per_px: number | null;
    source: "area" | "reference" | "manual";
    area_m2: number;
    reference: null | { start_px: Vec2; end_px: Vec2; length_m: number };
  };
  ceiling_height: { value: number; source: "default" | "user" | "photo" };
  walls: Wall[];
  openings: Opening[];
  rooms: Room[];
  furniture: Furniture[];
  avatar: { height: number; body_radius: number };
  settings: { grid_snap: 0.05 | 0.1; wall_snap: number; analysis_cell: number; warn_margin: number };
}

// ---- 분석 결과 (Scene에 저장하지 않음) ----
export type Level = "ok" | "warning" | "blocked";

export interface Conflict {
  type: "overlap" | "door_swing" | "clearance" | "path_blocked" | "unreachable" | "wrong_room" | "too_tall" | "window" | "entrance";
  source_id: string;
  target_id: string;
  /** source가 가구일 때 침범당한 클리어런스 id */
  clearance_id?: string;
  level: Exclude<Level, "ok">;
  /** 음수 = 겹친 깊이, 양수 = 남은 여유, null = 거리 개념 없음 */
  clearance_m: number | null;
  message: string;
}

export const CELL = { outside: 0, narrow: 1, isolated: 2, reachable: 3 } as const;

export interface GridResult { cols: number; rows: number; cell: number; origin: Vec2; cells: Uint8Array }

/** 방마다 들어가는 가장 큰 빈 원 */
export interface OpenCircle { room_id: string; radius: number; center: Vec2 }

export interface Analysis {
  open_circles: OpenCircle[];
  /** 현관에서 각 가구 앞(60cm)까지 가는 길의 가장 좁은 폭(m). 1.2m에서 자른다. 0 = 갈 수 없음 */
  passage_widths: Record<string, number>;
  passable_area_m2: number;
  passable_ratio: number;
  isolated_area_m2: number;
  unreachable_ids: string[];
  conflicts: Conflict[];
  grid: GridResult;
}
