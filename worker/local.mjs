/* PC 시험 서버 켜기: npm run local  →  http://localhost:8787/test.html */
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.join(here, "..");
const out = path.join(here, ".local-app");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const f of ["index.html", "foods.js", "manifest.webmanifest", "privacy.html", "icons"]) {
  cpSync(path.join(app, f), path.join(out, f), { recursive: true });
}
cpSync(path.join(here, "test.html"), path.join(out, "test.html"));

console.log("\n시험 화면: http://localhost:8787/test.html\n");
const wrangler = path.join(here, "node_modules", "wrangler", "bin", "wrangler.js");
spawn(process.execPath, [wrangler, "dev", "-c", "wrangler.local.toml", "--port", "8787"], { cwd: here, stdio: "inherit" })
  .on("exit", (code) => process.exit(code ?? 0));
