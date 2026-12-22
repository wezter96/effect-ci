import assert from "node:assert/strict";
import test from "node:test";
import { hostProfile, instanceTypes } from "../host-profile.ts";
import { workflowImages } from "../workflow-images.ts";
import { requiredImage } from "./host-images.ts";
import { checkRunMarker, localIsolatePeers, plannedChecks, selfHostContainerOptions, standaloneContainerOptions, standaloneProgram } from "./standalone-program.ts";
import { cacheIdentity } from "../../../packages/cloudflare/src/cache-identity.ts";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("standalone uid/non-login policy cannot restore the old root runner's transport snapshot", async () => {
  assert.equal(standaloneContainerOptions.loginShell, false);
  assert.match(standaloneContainerOptions.readyCommand, /process\.getuid\(\)!==1000/);
  const request = {
    repository: "https://github.com/acme/private.git",
    key: "acme/private",
    paths: ["node_modules/.vite/task-cache", "node_modules/.modules.yaml"],
    files: [],
  };
  const legacy = await cacheIdentity({
    ...request,
    container: { image: "workspace", instance: "standard-1" },
  });
  const current = await cacheIdentity({ ...request, container: standaloneContainerOptions });
  assert.notEqual(current, legacy);
});

test("standalone is the default deployment, with its own configurable identity; demo is explicit", () => {
  assert.deepEqual(hostProfile({ EFFECT_CI_PROFILE: "demo" }), { profile: "demo" });
  assert.deepEqual(hostProfile({}), {
    profile: "standalone", name: "effect-ci", root: ".", artifactsNamespace: "effect-ci",
    instance: "standard-4", maxRuns: 20, runContainers: 20, deployRefs: "refs/heads/main",
  });
  assert.deepEqual(
    hostProfile({
      EFFECT_CI_PROFILE: "standalone",
      EFFECT_CI_WORKER_NAME: "acme-ci",
      EFFECT_CI_PROJECT_ROOT: "apps/web",
      EFFECT_CI_INSTANCE_TYPE: "standard-3",
      EFFECT_CI_MAX_RUNS: "5",
      EFFECT_CI_RUN_CONTAINERS: "8",
      EFFECT_CI_DOCKERFILE: "./ci.Dockerfile",
    }),
    { profile: "standalone", name: "acme-ci", root: "apps/web", artifactsNamespace: "acme-ci",
      dockerfile: "./ci.Dockerfile", instance: "standard-3", maxRuns: 5, runContainers: 8, deployRefs: "refs/heads/main" },
  );
  for (const input of [
    { EFFECT_CI_PROFILE: "typo" },
    { EFFECT_CI_INSTANCE_TYPE: "huge" },
    { EFFECT_CI_MAX_RUNS: "0" },
    { EFFECT_CI_RUN_CONTAINERS: "101" },
    { EFFECT_CI_DOCKERFILE: "./Dockerfile.workspace", EFFECT_CI_WORKSPACE_IMAGE: "registry.cloudflare.com/a/b@sha256:" + "0".repeat(64) },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_PROJECT_ROOT: "../other" },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_PROJECT_ROOT: "/workspace" },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_WORKER_NAME: "bad/name" },
  ])
    assert.throws(() => hostProfile(input));
});

test("the standalone Alchemy stack owns its workflows without cross-Worker demo dependencies", () => {
  const config = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./self-host-stack.fixture.ts", import.meta.url))], {
    encoding: "utf8", env: { ...process.env, EFFECT_CI_WORKER_NAME: "acme-ci", EFFECT_CI_PROJECT_ROOT: "apps/web" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim().split("\n").at(-1)!);
  assert.equal(config.name, "acme-ci");
  assert.ok(config.main.endsWith("src/standalone-worker.ts"));
  assert.equal(config.root, "apps/web");
  assert.equal(config.instance, "standard-4");
  assert.equal(config.image, "cloudflare/debian-trixie");
  assert.equal(config.dockerfile, undefined);
  assert.deepEqual(config.concurrency, { limit: 20 });
  assert.equal(config.event, "cf.artifacts.repo.pushed");
  assert.equal(config.namespace, "acme-ci");
  assert.deepEqual(config.services, []);
  assert.deepEqual(config.workflows, [
    { type: "workflow", name: "EffectCIWorkflow", workflowName: "acme-ci", className: "EffectCIWorkflow" },
    { type: "workflow", name: "ArtifactsPushWorkflow", workflowName: "acme-ci-push", className: "ArtifactsPushWorkflow" },
  ]);
});

test("the self-host provisions the managed image as root, then runs project commands as node", () => {
  const options = selfHostContainerOptions(undefined, "0.1.2");
  assert.match(options.setupCommand, /effect-ci@0\.1\.2/);
  assert.equal(options.image, "cloudflare/debian-trixie");
  assert.equal(options.user, "node");
  assert.match(options.readyCommand, /process\.getuid\(\)!==1000/);
  for (const tool of ["git", "effect-ci", "pnpm", "vp"]) assert.match(options.setupCommand, new RegExp(`command -v ${tool}|bin/${tool}`));
  // A BYO Dockerfile is the named image "workspace", provisioned the same way.
  assert.equal(selfHostContainerOptions("workspace").image, "workspace");
});

test("only images with Docker Engine start a daemon; node may use it", () => {
  const options = selfHostContainerOptions(undefined, "0.1.2");
  assert.doesNotMatch(options.setupCommand, /docker/);
  assert.match(options.startCommand, /^\[ -x \/usr\/sbin\/dockerd \] \|\| exit 0;.*dockerd --group node/);
  assert.match(options.readyCommand, /docker info/);
  // An image without dockerd is ready at once, on every start (snapshot restores re-check readiness).
  const docker = options.readyCommand.slice(options.readyCommand.indexOf("&& ") + 3);
  assert.ok(!existsSync("/usr/sbin/dockerd"));
  assert.equal(execFileSync("/bin/sh", ["-c", `${docker}; echo ready`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), "ready\n");
});

test("the host deploy builds every CI.image Dockerfile its workflows name, by content", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-images-"));
  const named = (path: string) => `yield* CI.image(new URL(${JSON.stringify(path)}, import.meta.url))`;
  try {
    const dockerfile = "FROM node:24\nRUN apt-get install docker.io\n";
    for (const project of ["a", "b"]) {
      mkdirSync(join(root, project, ".cloudflare/ci"), { recursive: true });
      writeFileSync(join(root, project, ".cloudflare/ci/Dockerfile"), dockerfile);
      writeFileSync(join(root, project, ".cloudflare/ci/workflow.ts"), named("./Dockerfile"));
    }
    mkdirSync(join(root, "node_modules/x/.cloudflare/ci"), { recursive: true });
    writeFileSync(join(root, "node_modules/x/.cloudflare/ci/workflow.ts"), named("./missing"));
    // Identical Dockerfiles are one image, named as the run names it; paths resolve from the workflow file.
    const images = workflowImages(root);
    assert.equal(images.length, 1);
    assert.equal(images[0]!.name, CIInternal.imageName(dockerfile));
    assert.equal(images[0]!.dockerfile, join(root, "a/.cloudflare/ci/Dockerfile"));
    assert.match(images[0]!.name, /^image-[0-9a-f]{12}$/);
    writeFileSync(join(root, "b/.cloudflare/ci/workflow.ts"), named("./Dockerfil"));
    assert.throws(() => workflowImages(root), /b\/\.cloudflare\/ci\/workflow\.ts: CI\.image\(new URL\("\.\/Dockerfil", import\.meta\.url\)\) must name a Dockerfile/);
    writeFileSync(join(root, "b/.cloudflare/ci/workflow.ts"), named("../../../a/.cloudflare/ci/Dockerfile"));
    assert.throws(() => workflowImages(root), /inside the project/);

    // In the run: a typo fails everywhere; otherwise a no-op locally, passes in its
    // own image, and elsewhere asks for it by its path, for the run to build.
    const url = new URL("a/.cloudflare/ci/Dockerfile", `file://${root}/`);
    const previous = { cwd: process.cwd(), image: process.env.EFFECT_CI_IMAGE };
    process.chdir(join(root, "a"));
    try {
      delete process.env.EFFECT_CI_IMAGE;
      await assert.rejects(Effect.runPromise(CI.image(new URL("./Dockerfil", url))), /CI\.image: no Dockerfile at .*\/a\/\.cloudflare\/ci\/Dockerfil\./);
      await Effect.runPromise(CI.image(url));
      process.env.EFFECT_CI_IMAGE = images[0]!.name;
      await Effect.runPromise(CI.image(url));
      process.env.EFFECT_CI_IMAGE = "default";
      const required = await Effect.runPromise(Effect.flip(CI.image(url)));
      assert.match(required.message, new RegExp(`CI_IMAGE_REQUIRED: this workflow runs in the host's "${images[0]!.name}" image \\(\\.cloudflare/ci/Dockerfile\\)`));
      // The host builds it from the checkout: the path is the project's, never the Dockerfile text.
      assert.deepEqual(requiredImage(required, "a"), { image: images[0]!.name, path: "a/.cloudflare/ci/Dockerfile" });
      assert.doesNotMatch(required.message, /FROM node/);
    } finally {
      process.chdir(previous.cwd);
      if (previous.image === undefined) delete process.env.EFFECT_CI_IMAGE; else process.env.EFFECT_CI_IMAGE = previous.image;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an image is named after its Dockerfile and the context files it copies, like a lockfile", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-image-inputs-"));
  try {
    // The Dockerfile sits at the project root, so the lockfile is in its build context.
    mkdirSync(join(root, ".cloudflare/ci"), { recursive: true });
    writeFileSync(join(root, "Dockerfile.ci"), "FROM node:24\nCOPY --from=docker.io/cloudflare/sandbox:1.0.0 /usr/local/bin/sandbox-shim /usr/local/bin/\n" +
      "COPY pnpm-lock.yaml pnpm-workspace.yaml ./\nRUN pnpm fetch\n");
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(root, "README.md"), "not copied\n");
    writeFileSync(join(root, ".cloudflare/ci/workflow.ts"), 'yield* CI.image(new URL("../../Dockerfile.ci", import.meta.url))');
    const named = () => workflowImages(root)[0]!.name;
    const first = named();
    // What the run computes is what the host deploy built: CI.image passes in it.
    const previous = { cwd: process.cwd(), image: process.env.EFFECT_CI_IMAGE };
    process.chdir(root);
    try {
      process.env.EFFECT_CI_IMAGE = first;
      await Effect.runPromise(CI.image(new URL("Dockerfile.ci", `file://${root}/`)));
    } finally {
      process.chdir(previous.cwd);
      if (previous.image === undefined) delete process.env.EFFECT_CI_IMAGE; else process.env.EFFECT_CI_IMAGE = previous.image;
    }
    writeFileSync(join(root, "README.md"), "edited, still not copied\n");
    assert.equal(named(), first);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n");
    const second = named();
    assert.notEqual(second, first);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.equal(named(), first);
    // A Dockerfile that copies nothing from its context keeps its Dockerfile-only name.
    assert.equal(CIInternal.imageName("FROM node:24\n", root), CIInternal.imageName("FROM node:24\n"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("this repository's container recipes name two CI.image Dockerfiles", () => {
  const images = workflowImages(fileURLToPath(new URL("../../../examples", import.meta.url)));
  assert.deepEqual(images.map(image => image.dockerfile.split("/examples/")[1]).sort(),
    ["customize-container/.cloudflare/ci/Dockerfile", "docker-in-docker/.cloudflare/ci/Dockerfile"]);
});

test("the Worker accepts exactly the instance types the deploy profile accepts", () => {
  const worker = readFileSync(new URL("./standalone-worker.ts", import.meta.url), "utf8");
  assert.match(worker, new RegExp(`instanceTypes = ${JSON.stringify(instanceTypes).replaceAll(",", ", ").replace(/[[\]]/g, "\\$&")} as const`));
});

test("standalone selects authored goals in root and nested workspaces without running the default", async () => {
  const repository = mkdtempSync(join(tmpdir(), "effect-ci-hosted-workflow-"));
  try {
  for (const root of [".", "apps/web"]) {
    const project = join(repository, root);
    mkdirSync(join(project, ".cloudflare/ci"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module", packageManager: "pnpm@12.10.0" }));
    // Exercise the real frozen CI install, not an ambient local-mode install.
    // Reuse the tracked no-dependency fixture's locked package-manager identity.
    writeFileSync(join(project, "pnpm-lock.yaml"),
      readFileSync(new URL("../../../examples/node-pnpm/pnpm-lock.yaml", import.meta.url), "utf8"));
    writeFileSync(join(project, ".cloudflare/ci/workflow.ts"), `
      import * as CI from "@effect-ci/ci";
      const setup = CI.action("shared setup", () => function* () {
        const source = yield* CI.Source;
        yield* (yield* source.checkout).exec("printf setup >> setup.txt");
      });
      export const notes = CI.action("conference notes", () => function* () {
        yield* setup();
        const source = yield* CI.Source;
        return yield* (yield* source.checkout).exec("printf authored > notes.txt");
      });
      export const build = CI.action("build", () => function* () {
        yield* setup();
        const source = yield* CI.Source;
        return yield* (yield* source.checkout).exec("printf built > build.txt");
      });
      const all = CI.action("default suite", () => function* () {
        const source = yield* CI.Source;
        return yield* (yield* source.checkout).exec("printf default > default.txt");
      });
      export default CI.workflow("my conference workflow", () => all());
    `);
    const commands: Array<{ cwd: string; command: string }> = [];
    const output: string[] = [];
    const run = (targets: ReadonlyArray<string> = []) => CI.runPromise(standaloneProgram(root, targets).workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(repository)) },
      workspaceFileSystem: {
        readFile: (workspace, path) =>
          Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
      },
      executor: {
        execute: (command) => Effect.sync(() => {
          commands.push({ cwd: command.workspace.cwd, command: command.command });
          // Only the transport's image-local runtime path changes for this local
          // process proof. The real CLI discovers and imports the project itself.
          const local = command.command.replaceAll("/opt/effect-ci/src/hosted.ts",
            fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url)));
          try {
            const stdout = execFileSync("/bin/sh", ["-c", local], { cwd: command.workspace.cwd,
              env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });
            output.push(stdout);
            return { exitCode: 0, stdout, stderr: "" };
          } catch (error) {
            const failure = error as { status: number; stdout: string; stderr: string };
            return { exitCode: failure.status ?? 1, stdout: failure.stdout, stderr: failure.stderr };
          }
        }),
      },
    });
    await run(["notes", "build"]);
    assert.ok(output.some(text => text.includes("CI execution summary: my conference workflow/notes+build")));
    assert.equal(readFileSync(join(project, "notes.txt"), "utf8"), "authored");
    assert.equal(readFileSync(join(project, "build.txt"), "utf8"), "built");
    assert.equal(readFileSync(join(project, "setup.txt"), "utf8"), "setup");
    assert.equal(existsSync(join(project, "default.txt")), false);
    assert.ok(commands.every((command) => command.cwd === project));
    assert.equal(commands.filter((command) => command.command.includes("install")).length, 1);
    assert.ok(commands.find((command) => command.command.includes("install"))?.command.includes("--frozen-lockfile"));
    await assert.rejects(run(["notes", "missing"]));
    assert.equal(readFileSync(join(project, "setup.txt"), "utf8"), "setup",
      "all requested goals are checked before any authored action executes");
    assert.equal(existsSync(join(project, "default.txt")), false);
    await run();
    assert.equal(readFileSync(join(project, "default.txt"), "utf8"), "default");
  }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("standalone treats a committed empty ci.ts marker as the usual CI scripts", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-marker-"));
  try {
    mkdirSync(join(project, ".cloudflare/ci"), { recursive: true });
    writeFileSync(join(project, ".cloudflare/ci/ci.ts"), "");
    writeFileSync(join(project, "package.json"), JSON.stringify({ packageManager: "pnpm@12.8.1", scripts: { dev: "vp dev", lint: "vp lint", build: "vp build" } }));
    const commands: string[] = [];
    await CI.runPromise(standaloneProgram(".").workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(project)) },
      workspaceFileSystem: {
        readFile: (workspace, path) =>
          Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
      },
      executor: { execute: (command) => Effect.sync(() => { commands.push(command.command); return { exitCode: 0, stdout: "", stderr: "" }; }) },
    });
    assert.ok(commands.some(command => command.includes("$r run lint build --format=text")), commands.join("\n"));
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** The host program on this machine: each host step's commands, with when they ran. Each
 * step has its own copy of `project`, as each has its own Container and checkout on the host.
 * The CLI is this checkout's (the image's /opt/effect-ci), run for real. */
const runHost = async (project: string, program: ReturnType<typeof standaloneProgram>,
  exitCode: (stepId: string) => number | undefined = () => undefined) => {
  const commands: Array<{ readonly stepId: string; readonly command: string; readonly started: number; readonly ended: number }> = [];
  const cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url));
  const copies = new Map<string, string>();
  const checkout = (stepId: string, cwd: string) => {
    let copy = copies.get(stepId);
    if (!copy) {
      copy = mkdtempSync(join(tmpdir(), "effect-ci-host-step-"));
      cpSync(project, copy, { recursive: true });
      copies.set(stepId, copy);
    }
    return cwd.replace(project, copy);
  };
  let failure: unknown;
  try {
    await CI.runPromise(program.workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(project)) },
      workspaceFileSystem: {
        readFile: (workspace, path, stepId) =>
          Effect.sync(() => { try { return readFileSync(join(checkout(stepId, workspace.cwd), path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path, stepId) => Effect.sync(() => existsSync(join(checkout(stepId, workspace.cwd), path))),
      },
      executor: {
        execute: ({ command, stepId, workspace }) => Effect.promise(() => new Promise(resolve => {
          const started = Date.now();
          const code = command.includes(checkRunMarker) ? exitCode(stepId) : undefined;
          if (code !== undefined) {
            commands.push({ stepId, command, started, ended: started });
            return resolve({ exitCode: code, stdout: "", stderr: "effect-ci: superseded\n" });
          }
          execFile("/bin/sh", ["-c", command.replaceAll("/opt/effect-ci/src/hosted.ts", cli)], {
            cwd: checkout(stepId, workspace.cwd), env: { PATH: process.env.PATH, CHECK_SECONDS: "1" }, encoding: "utf8", timeout: 60_000,
          }, (error, stdout, stderr) => {
            commands.push({ stepId, command, started, ended: Date.now() });
            resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
          });
        })),
      },
    });
  } catch (error) { failure = error; }
  finally { for (const copy of copies.values()) rmSync(copy, { recursive: true, force: true }); }
  return { commands, failure };
};

/** A temporary copy of examples/supersede-by-inputs: check-a reads a/, check-b reads b/. */
const twoChecks = () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-checks-"));
  const example = fileURLToPath(new URL("../../../examples/supersede-by-inputs/", import.meta.url));
  mkdirSync(join(project, ".git"));
  for (const file of ["check.mjs", "a/input.txt", "b/input.txt", ".cloudflare/ci/workflow.ts"]) {
    mkdirSync(join(project, file, ".."), { recursive: true });
    writeFileSync(join(project, file), readFileSync(join(example, file)));
  }
  return project;
};

test("the host plans a project in one Container, then runs each check in its own, at once", async () => {
  const project = twoChecks();
  try {
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    // `project workflow` plans; each check is a host step of its own, so a Container of its own.
    assert.ok(commands.some(({ stepId, command }) => stepId === "project workflow" && command.includes("GOALS=''")));
    const run = (check: string, target: string) => commands.find(({ stepId, command }) => stepId === check && command.includes(`$r run ${target} `));
    const [a, b] = [run("check-a", "checkA"), run("check-b", "checkB")];
    assert.ok(a && b, commands.map(({ stepId, command }) => `${stepId}: ${command}`).join("\n"));
    assert.ok(a.command.includes(checkRunMarker) && b.command.includes(checkRunMarker));
    assert.ok(a.started < b.ended && b.started < a.ended, "the two checks ran at the same time");
    assert.equal(commands.filter(({ command }) => command.includes("$r run")).length, 2, "nothing ran the whole workflow");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// A check a newer commit cancelled (exit 130) fails its run, but the other check runs to the
// end: its result counts for the newer commit, whose run waits for it.
test("a check that fails or is cancelled leaves the run's other checks running to the end", async () => {
  const project = twoChecks();
  try {
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }),
      stepId => stepId === "check-a" ? 130 : undefined);
    assert.ok(failure, "the run fails");
    const b = commands.find(({ stepId, command }) => stepId === "check-b" && command.includes("$r run checkB "));
    assert.ok(b, "check-b finished before the run failed");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("a zero-config project's scripts run as checks of their own on the host", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-zero-config-"));
  try {
    const example = fileURLToPath(new URL("../../../examples/zero-config/", import.meta.url));
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, "app"));
    for (const file of ["package.json", "package-lock.json", "app/index.js"]) writeFileSync(join(project, file), readFileSync(join(example, file)));
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    // The usual scripts it has: lint, test and build (not format), each in its own Container.
    assert.ok(commands.some(({ stepId, command }) => stepId === "project workflow" && command.includes("GOALS='lint test build'")));
    assert.deepEqual(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId).sort(), ["build", "lint", "test"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("a project's checks are the actions nothing else runs on its way; ordering and rollbacks hold", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], extra: object = {}) => ({ id, dependencies, after: [], ...extra });
  const nodes = [
    node("checkout"), node("install", ["checkout"]), node("lint", ["install"]), node("unit tests", ["install"]),
    node("build", ["install"]), node("deploy", ["build"], { after: ["unit tests"] }), node("restore", ["checkout"], { rollbackFor: "deploy" }),
    node("e2e", ["build"], { optional: true }),
  ];
  // What `effect-ci run` selects: export names, each the action its own plan runs.
  const targets = { lint: "lint", test: "unit tests", build: "build", deploy: "deploy", e2e: "e2e" };
  const planned = (goals: ReadonlyArray<string> = [], exported: object = targets) => plannedChecks({ plan: { plan: { nodes } }, targets: exported }, goals);
  assert.deepEqual(planned(), [
    { target: "lint", stepId: "lint", after: [], optional: false },
    { target: "test", stepId: "unit tests", after: [], optional: false },
    { target: "deploy", stepId: "deploy", after: ["unit tests"], optional: false },
    { target: "e2e", stepId: "e2e", after: [], optional: true },
  ]);
  // Goals: only those, and a goal another goal runs on its way is not run twice.
  assert.deepEqual(planned(["build", "deploy"])?.map(check => check.target), ["deploy"]);
  // A check `effect-ci run` can't select (not exported) runs the whole workflow instead.
  assert.equal(planned([], { lint: "lint", test: "unit tests", deploy: "deploy" }), undefined);
  // A project action named like a host step keeps its target, under another step name.
  assert.deepEqual(plannedChecks({ plan: { plan: { nodes: [node("checkout")] } }, targets: { checkout: "checkout" } }, []),
    [{ target: "checkout", stepId: "checkout (check)", after: [], optional: false }]);
  assert.equal(plannedChecks({ plan: { ok: false, error: { code: "CI_UNKNOWN_TARGET" } }, targets: {} }, []), undefined);
});

test("standalone rejects shell syntax and ambiguous goal lists before workspace execution", () => {
  for (const targets of [["--help"], ["notes; echo unsafe"], ["notes", "notes"], Array(17).fill("notes")]) {
    assert.throws(() => standaloneProgram(".", targets), /Invalid project goals/);
  }
});


test("the app package includes deployment sources without private config or generated runtimes", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-app-package-"));
  try {
    execFileSync("pnpm", ["pack", "--pack-destination", directory], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "pipe",
    });
    const files = execFileSync("tar", ["-tzf", join(directory, "effect-ci-app-0.0.0.tgz")], { encoding: "utf8" }).trim().split("\n");
    for (const file of files) {
      assert.doesNotMatch(file, /(?:^|\/)(?:\.env[^/]*|[^/]*\.env|\.npmrc|\.git|\.standalone-runtime[^/]*)(?:\/|$)/);
    }
    for (const file of ["infrastructure.ts", "host-profile.ts", "host-source.ts", "src/standalone-worker.ts"]) {
      assert.ok(files.includes(`package/${file}`), `Missing deployment source: ${file}`);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the host's global CLI gets the local-isolate peers at the versions local checks lock", () => {
  const { dependencies } = JSON.parse(readFileSync(fileURLToPath(new URL("../../../packages/cloudflare-dynamic-worker/package.json", import.meta.url)), "utf8"));
  assert.deepEqual([...localIsolatePeers], ["esbuild", "miniflare"].map(name => `${name}@${dependencies[name]}`));
  assert.match(selfHostContainerOptions().setupCommand, /npm install --global .*esbuild@.* miniflare@/);
});

test("a host run reports its passing checks for receipts from a monorepo subfolder, as from the root", async () => {
  const repository = mkdtempSync(join(tmpdir(), "effect-ci-host-evidence-"));
  // Stands in for the CLI: it writes one evidence line where the host said to.
  const cli = join(repository, ".git/fake-cli.sh");
  try {
    mkdirSync(join(repository, ".git"));
    writeFileSync(cli, `printf '{"check":"lint"}\\n' >> "$EFFECT_CI_HOST_EVIDENCE"\n`);
    for (const root of [".", "packages/a"]) {
      const project = join(repository, root);
      mkdirSync(join(project, ".cloudflare/ci"), { recursive: true });
      writeFileSync(join(project, ".cloudflare/ci/workflow.ts"), "export default {}\n");
      const reports: string[] = [];
      await CI.runPromise(standaloneProgram(root, [], undefined, undefined, undefined, undefined,
        async lines => { reports.push(lines); }).workflow, {
        output: "silent",
        ci: true,
        source: { checkout: Effect.sync(() => CI.Workspace.local(repository)) },
        workspaceFileSystem: {
          readFile: (workspace, path) =>
            Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
          exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
        },
        executor: {
          execute: (command) => Effect.sync(() => {
            try {
              execFileSync("/bin/sh", ["-c", command.command.replace("$r run", `sh ${cli}`)], { cwd: command.workspace.cwd, stdio: "pipe" });
              return { exitCode: 0, stdout: "", stderr: "" };
            } catch (error) {
              return { exitCode: 1, stdout: "", stderr: String((error as { stderr?: unknown }).stderr) };
            }
          }),
        },
      });
      assert.deepEqual(reports, ['{"check":"lint"}\n'], root);
    }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});
