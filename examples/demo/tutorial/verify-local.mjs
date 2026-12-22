// Runnable local journey. No GitHub repository, host, deployment, or Slack writes.
import { execFileSync } from "node:child_process";
import console from "node:console";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "effect-ci-walkthrough-"));
const project = join(directory, "app");
mkdirSync(join(project, "src"), { recursive: true });
// Like the starter: output lands under .cloudflare, which exists before the first build,
// so tsc's listing of the project root doesn't change when the build writes output.
mkdirSync(join(project, ".cloudflare/types"), { recursive: true });
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const command = (file, args, cwd = project) => {
  const output = execFileSync(file, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, AI_AGENT: "", EFFECT_CI_REMOTE_URL: "" },
  });
  writeFileSync(join(directory, `${++sequence}.log`), output);
  return output;
};
let sequence = 0;
const run = (...args) => command(process.execPath, [cli, ...args]);
const manifest = {
  name: "walkthrough-local-proof",
  private: true,
  type: "module",
  packageManager: "pnpm@12.10.0",
  scripts: { build: "tsc -b && vp build" },
  devDependencies: { "vite-plus": "1.8.0", typescript: "7.1.0-beta" },
};
const saveManifest = () =>
  writeFileSync(join(project, "package.json"), JSON.stringify(manifest, null, 2));
saveManifest();
writeFileSync(
  join(project, ".gitignore"),
  "node_modules/\n.cloudflare/output/\n.vite/\n*.tsbuildinfo\n",
);
writeFileSync(
  join(project, "index.html"),
  '<div id="app"></div><script type="module" src="/src/main.ts"></script>',
);
writeFileSync(join(project, "src/main.ts"), 'document.title = "Cloudflare";');
writeFileSync(
  join(project, "tsconfig.json"),
  JSON.stringify({ compilerOptions: { noEmit: true }, include: ["src"] }),
);
writeFileSync(
  join(project, "vite.config.ts"),
  'import { defineConfig } from "vite-plus"; export default defineConfig({ build: { outDir: ".cloudflare/output" } });',
);
command("pnpm", ["install", "--offline"]);
const discovered = JSON.parse(run("list", "--format=json"));
if (!discovered.targets.includes("build")) throw new Error("Build was not discovered");
run("plan", "build", "--format=mermaid");
// No input or output configuration: Vite+ traces the scripts' reads and writes.
// TypeScript 7.1's macOS tsc is traced; 7.0's is not (vite-task#587).
run("run", "build", "--format=text");
const repeated = run("run", "build", "--format=text");
if (!/tsc -b ◉ cache hit/.test(repeated) || !/vp build ◉ cache hit/.test(repeated))
  throw new Error("Repeated build did not report a cache hit");
rmSync(join(project, ".cloudflare/output"), { recursive: true });
const restored = run("run", "build", "--format=text");
if (
  !/tsc -b ◉ cache hit/.test(restored) ||
  !/vp build ◉ cache hit/.test(restored) ||
  !existsSync(join(project, ".cloudflare/output/index.html"))
)
  throw new Error("A cache hit did not restore deleted output");
writeFileSync(join(project, "src/main.ts"), 'document.title = "Effect CI";');
const changed = run("run", "build", "--format=text");
if (!/tsc -b ○ cache miss/.test(changed) || !/vp build ○ cache miss/.test(changed))
  throw new Error("Changed source did not report a cache miss");

// Step 9: an authored workflow runs exactly its commands. Outside a package script, Vite+
// doesn't cache them, so the build runs every time.
delete manifest.scripts;
saveManifest();
mkdirSync(join(project, ".cloudflare/ci"), { recursive: true });
const authoredWorkflow = (file) =>
  cpSync(fileURLToPath(new URL(file, import.meta.url)), join(project, ".cloudflare/ci/ci.ts"));
const authored = (label) => {
  const output = run("run", "build", "--format=text", "-v");
  if (!/✓ build depends on install/.test(output))
    throw new Error(`${label}: the build did not pass`);
  if (existsSync(join(project, "vite.config.js")))
    throw new Error(`${label}: a synthesized vite.config.js was left behind`);
  return output;
};
authoredWorkflow("ci.exec.ts");
authored("First exec build");
if (/cache hit/.test(authored("Repeated exec build")))
  throw new Error("A command outside a package script reported a Vite+ cache hit");

// Running it as the build script caches it again.
manifest.scripts = { build: "tsc -b && vp build" };
saveManifest();
authoredWorkflow("ci.sdk.ts");
authored("First script build");
const execRepeated = authored("Repeated script build");
if (!/tsc -b ◉ cache hit/.test(execRepeated) || !/vp build ◉ cache hit/.test(execRepeated))
  throw new Error("Repeated script build did not report a cache hit");
rmSync(join(project, ".cloudflare/output"), { recursive: true });
const execRestored = authored("Restored script build");
if (
  !/vp build ◉ cache hit/.test(execRestored) ||
  !existsSync(join(project, ".cloudflare/output/index.html"))
)
  throw new Error("A script cache hit did not restore deleted output");
writeFileSync(join(project, "src/main.ts"), 'document.title = "Effect CI exec";');
const execChanged = authored("Changed script build");
if (!/tsc -b ○ cache miss: 'src\/main\.ts' modified/.test(execChanged))
  throw new Error("Changed source did not report a script cache miss naming src/main.ts");

const proof = {
  project,
  logs: directory,
  discovered: discovered.targets,
  localBuild: "passed",
  repeatedBuild: "cache hit",
  deletedOutput: "restored",
  changedSource: "cache miss",
  execBuild:
    "runs uncached; as the build script: cache hit, output restored, miss naming src/main.ts",
  notExercised: [
    "React/Worker starter",
    "GitHub repo/PR/checks",
    "OIDC host",
    "remote cache transport",
    "Slack",
  ],
};
writeFileSync(join(directory, "proof.json"), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
