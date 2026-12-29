// 표준 입력의 {scene, mode}를 프론트엔드가 실제로 쓰는 검사(lib/validate.ts)와 최적화 엔진(lib/optimizer.ts)에 넣고
// {errors, outcome}을 표준 출력에 JSON으로 낸다. 화면과 같은 Vite 설정으로 불러온다(frontend에서 npm install 필요).
import { readFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../frontend", import.meta.url));
const { createServer } = await import(pathToFileURL(createRequire(`${root}/package.json`).resolve("vite")).href);
const server = await createServer({
  root, configFile: `${root}/vite.config.ts`, logLevel: "error", appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const { scene, mode } = JSON.parse(readFileSync(0, "utf8"));
  const { validateScene } = await server.ssrLoadModule("/src/lib/validate.ts");
  const { optimize } = await server.ssrLoadModule("/src/lib/optimizer.ts");
  const errors = validateScene(scene);
  writeSync(1, JSON.stringify({ errors, outcome: errors.length ? null : optimize(scene, mode) }));
} finally {
  await server.close();
}
