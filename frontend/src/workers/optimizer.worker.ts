import { optimize, type Mode, type Options } from "../lib/optimizer";
import type { Scene } from "../lib/types";

const ctx = self as unknown as { onmessage: (e: MessageEvent<{ scene: Scene; mode: Mode; options: Options }>) => void; postMessage: (m: unknown) => void };
ctx.onmessage = (e) => ctx.postMessage(optimize(e.data.scene, e.data.mode, e.data.options));
