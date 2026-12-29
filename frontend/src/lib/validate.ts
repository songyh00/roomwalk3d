import Ajv2020 from "ajv/dist/2020";
import schema from "@shared/scene.schema.json";
import { wallFrame } from "./geometry";
import type { Scene } from "./types";

const check = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

/** 형식(JSON Schema) 검사 후, 스키마로 표현할 수 없는 참조 관계를 검사한다. */
export function validateScene(data: unknown): string[] {
  if (!check(data)) return (check.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
  const s = data as unknown as Scene, errors: string[] = [], ids = new Set<string>();
  for (const x of [...s.walls, ...s.openings, ...s.rooms, ...s.furniture]) {
    if (ids.has(x.id)) errors.push(`id 중복: ${x.id}`);
    ids.add(x.id);
  }
  for (const w of s.walls) if (!(wallFrame(w).length > 0.01)) errors.push(`${w.id}: 벽 길이가 0입니다`);
  for (const w of s.walls) {
    const list = s.openings.filter((o) => o.wall_id === w.id).sort((a, b) => a.offset - b.offset);
    list.forEach((o, i) => {
      if (o.offset + o.width > wallFrame(w).length + 1e-6) errors.push(`${o.id}: 벽 ${w.id} 밖으로 나갑니다`);
      if (i && list[i - 1].offset + list[i - 1].width > o.offset + 1e-6) errors.push(`${o.id}: ${list[i - 1].id}과 겹칩니다`);
    });
  }
  for (const o of s.openings) if (!s.walls.some((w) => w.id === o.wall_id)) errors.push(`${o.id}: 벽 ${o.wall_id}이 없습니다`);
  const n = s.openings.filter((o) => o.is_entrance).length;
  if (n !== 1) errors.push(`현관(is_entrance)은 정확히 1개여야 합니다 (현재 ${n}개)`);
  for (const f of s.furniture) if (!s.rooms.some((r) => r.id === f.room_id)) errors.push(`${f.id}: 방 ${f.room_id}이 없습니다`);
  for (const f of s.furniture) for (const c of f.clearances)
    if (!(c.span[0] >= 0 && c.span[0] < c.span[1] && c.span[1] <= 1)) errors.push(`${f.id}.${c.id}: span은 0~1에서 증가해야 합니다`);
  return errors;
}
