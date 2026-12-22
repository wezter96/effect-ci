import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import type { TrustedEvidence } from "@effect-ci/ci/input-evidence-match";
import * as Effect from "effect/Effect";
import { buildCommand, pushCommand, type RequiredImage } from "./host-images.ts";

// Outside the checkout, so it never changes a traced directory listing.
const trustedEvidencePath = "/tmp/effect-ci-trusted-evidence.json";
// Where the run's CLI reports its own passing checks: inside `.git`, which no traced
// directory listing includes, and which a workspace snapshot carries to the host.
const hostEvidenceFile = ".git/effect-ci-host-evidence.jsonl";
/** The CLI's `CI_APPROVAL_UNAVAILABLE` exit (ExitCode.approval). */
const approvalExitCode = 4;
const maxApprovals = 16;
const approvalUnavailable = /CI_APPROVAL_UNAVAILABLE\]?:? No approval handler is available for ([^\s]+)/;
const text = (value: unknown, limit: number) => typeof value === "string" && value.trim() !== "" ? value.slice(0, limit) : undefined;

interface WorkspaceApprovalRequest {
  readonly stepId: string;
  readonly title: string;
  readonly summary: string;
  readonly approveLabel?: string;
  readonly rejectLabel?: string;
  /** From a CLI without the request line: only a run-wide decision reaches it. */
  readonly legacy: boolean;
}

/** The request the workspace CLI reported on stderr, or (an older CLI) its error. */
const approvalRequestOf = (error: CI.CommandError): WorkspaceApprovalRequest | undefined => {
  const output = `${error.output?.stderr ?? ""}\n${error.details ?? ""}`;
  const line = output.split("\n").reverse().find(line => line.startsWith(CIInternal.approvalRequestMarker));
  if (line) {
    try {
      const value = JSON.parse(line.slice(CIInternal.approvalRequestMarker.length)) as Record<string, unknown>;
      const stepId = text(value.stepId, 128), title = text(value.title, 200), summary = text(value.summary, 2000);
      if (stepId && title && summary && CIInternal.approvalEnvironmentName(stepId) !== "EFFECT_CI_APPROVAL_") {
        const approveLabel = text(value.approveLabel, 64), rejectLabel = text(value.rejectLabel, 64);
        return { stepId, title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), legacy: false };
      }
    } catch { /* Not a request line; fall back to the error text. */ }
  }
  const stepId = approvalUnavailable.exec(`${output}\n${error.output?.stdout ?? ""}`)?.[1];
  return stepId ? { stepId, title: `Approve ${stepId}?`,
    summary: `The project workflow's ${stepId} action requested approval.`, legacy: true } : undefined;
};

/** Cloudflare-managed image: Node.js 24 on Debian trixie slim. Nothing to build or push. */
export const managedImage = "cloudflare/debian-trixie";

export const localIsolatePeers = ["esbuild@0.28.2", "miniflare@5.20260930.0-alpha"] as const;

/** Root provisioning on each fresh image start (snapshot restores already carry
 * it). Every step is skipped when the image already has it, so a BYO Dockerfile
 * can preinstall any of them to start faster. The Effect CI runtime is the
 * published CLI at this host's version: the same `effect-ci run`. */
export const standaloneSetup = (cliVersion: string) => [
  "set -eu",
  "if ! command -v git >/dev/null || ! command -v curl >/dev/null || ! command -v python3 >/dev/null; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "bash ca-certificates curl git python3 >/dev/null && rm -rf /var/lib/apt/lists/*; fi",
  `command -v effect-ci >/dev/null || npm install --global --no-fund --no-audit --loglevel=error effect-ci@${cliVersion}`,
  // The CLI's optional peers for local project checks (workerd via Miniflare). A
  // project-installed CLI gets them from the project; the host's global CLI resolves
  // them as global siblings. Pinned to packages/cloudflare-dynamic-worker's versions.
  `[ -d "$(npm root --global)/miniflare" ] || npm install --global --no-fund --no-audit --loglevel=error ${localIsolatePeers.join(" ")}`,
  "command -v pnpm >/dev/null || npm install --global --no-fund --no-audit --loglevel=error pnpm@12.10.0",
  // The CLI's Linux tracer: the host traces each check's reads to supersede it by inputs.
  "t=\"$(npm root --global)/effect-ci/trace/linux-x64/effect-ci-trace\"; [ -x /usr/local/bin/effect-ci-trace ] || [ ! -x \"$t\" ] || ln -sf \"$t\" /usr/local/bin/effect-ci-trace",
  "mkdir -p /workspace && chown node:node /workspace",
  // The installed vp hands `vp run` to each project's own vite-plus.
  "if [ ! -x /home/node/.vite-plus/bin/vp ]; then curl -fsSL -o /tmp/install-vp.sh https://vite.plus && " +
    "su node -s /bin/sh -c 'HOME=/home/node CI=1 VP_VERSION=1.6.0 VP_HOME=/home/node/.vite-plus VP_NODE_MANAGER=no VP_PM_MANAGER=no bash /tmp/install-vp.sh >/dev/null' && " +
    "rm /tmp/install-vp.sh; fi",
  "ln -sf /home/node/.vite-plus/bin/vp /usr/local/bin/vp",
].join("\n");

export const standaloneContainerOptions = {
  image: "workspace",
  loginShell: false,
  readyCommand: "/usr/local/bin/node -e 'if(process.getuid()!==1000)process.exit(1)'",
} as const;

/** An image with Docker Engine (a workflow's CI.image Dockerfile installs it)
 * gets the daemon like ubuntu-latest: started as root after every start, since
 * snapshots keep files but not processes. `node` may use it, like the runner user. */
export const startDockerd = "[ -x /usr/sbin/dockerd ] || exit 0; /usr/bin/docker info >/dev/null 2>&1 && exit 0; " +
  "rm -f /var/run/docker.pid /var/run/docker.sock /var/run/docker/containerd/containerd.pid; " +
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin setsid /usr/sbin/dockerd --group node >/var/log/dockerd.log 2>&1 </dev/null &";

/** The self-host: the managed image (or a BYO image) provisioned at start.
 * Project commands run as `node` (uid 1000), never as the provisioning root. */
export const selfHostContainerOptions = (image: string = managedImage, cliVersion = "latest") => ({
  ...standaloneContainerOptions,
  image,
  user: "node",
  setupCommand: standaloneSetup(cliVersion),
  startCommand: startDockerd,
  readyCommand: `${standaloneContainerOptions.readyCommand} && ` +
    // Without dockerd, ready. Grouped: a bare `a || for …; done; echo; exit 1` would
    // fail every image without it (the retry only passed because the container was up).
    "{ [ ! -x /usr/sbin/dockerd ] || { for i in $(seq 1 150); do docker info >/dev/null 2>&1 && exit 0; sleep 0.2; done; " +
    "echo 'Docker daemon did not start:' >&2; tail -20 /var/log/dockerd.log >&2; exit 1; }; }",
});

/** The container a run builds its CI.image in: the host's image plus Docker
 * Engine, installed as root at start (Debian's docker.io, as in the
 * docker-in-docker recipe) and started like any image with dockerd. `node`
 * runs the build; the run's credentials never reach it. */
export const imageBuilderSetup = [
  "set -eu",
  "if ! command -v dockerd >/dev/null || ! command -v git >/dev/null; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "ca-certificates git docker.io docker-cli docker-buildx iptables >/dev/null && rm -rf /var/lib/apt/lists/*; fi",
  "mkdir -p /workspace && chown node:node /workspace",
].join("\n");

export const imageBuilderContainerOptions = (image: string = managedImage) => ({
  ...selfHostContainerOptions(image),
  setupCommand: imageBuilderSetup,
});

/** The steps a run adds to build the CI.image it needs (host-images.ts):
 * check out the run's commit, `docker build` from it with no credentials, then
 * push with the short-lived registry credential only that step receives. */
export function imageBuildProgram(required: RequiredImage) {
  const checkout = CI.action("checkout", () => function* () {
    const source = yield* CI.Source;
    return yield* source.checkout;
  });
  const build = CI.action(`build ${required.image}`, () => function* () {
    const repository = yield* checkout();
    return yield* repository.exec(buildCommand(required), { cache: false });
  });
  const push = CI.action(`push ${required.image}`, () => function* () {
    const repository = yield* build();
    return yield* repository.exec(pushCommand(required.image), { cache: false });
  });
  return CI.workflow(`build ${required.image}`, () => push());
}

/** Marks the command that runs one planned check in its own Container. The host
 * supersedes that command, by inputs, on the run's branch; nothing else it runs. */
export const checkRunMarker = "EFFECT_CI_HOST_CHECK=1";
export const isCheckRun = (_stepId: string, command: string) => command.includes(checkRunMarker);
/** Containers a run's checks use at once, unless the host is configured otherwise:
 * GitHub Free's concurrent-job limit, as for runs. */
export const defaultRunContainers = 20;
// Inside `.git`, like the evidence file: never part of a traced listing.
const planFile = ".git/effect-ci-plan.json";

/** One check the host forks: a project action, with the checks it must wait for. */
export interface PlannedCheck {
  /** What `effect-ci run <target>` selects: the action's export name. */
  readonly target: string;
  /** The host's step: the action's id, renamed only when it clashes with the host's own steps. */
  readonly stepId: string;
  /** Checks that run before this one: the project ordered them (`after`). */
  readonly after: ReadonlyArray<string>;
  readonly optional: boolean;
}

interface PlanNodeShape {
  readonly id: string;
  readonly dependencies: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly optional?: boolean;
  readonly rollbackFor?: string;
}

const hostSteps = new Set(["checkout", "project workflow", "planned checks"]);
const targetName = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/;

/** Runs in the project's Container after install (`R` is the CLI, `GOALS` and `FLAGS`
 * the run's): the project's plan (`effect-ci plan --format=json`), and the action
 * each exported target (`effect-ci list`) selects, from that target's own plan. */
export const planScript = `import { exec } from "node:child_process"
const run = args => new Promise(resolve => exec(process.env.R + " " + args + " " + process.env.FLAGS + " --format=json",
  { maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => { try { resolve(JSON.parse(stdout)) } catch { resolve(undefined) } }))
const [plan, list] = await Promise.all([run("plan " + process.env.GOALS), run("list")])
const names = (list?.targets ?? []).filter(name => /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name))
const targets = await Promise.all(names.map(async name => {
  const nodes = (await run("plan " + name))?.plan?.nodes ?? []
  const consumed = new Set(nodes.flatMap(node => node.dependencies))
  const roots = nodes.filter(node => !consumed.has(node.id))
  return [name, roots.length === 1 ? roots[0].id : undefined]
}))
process.stdout.write(JSON.stringify({ plan, targets: Object.fromEntries(targets.filter(([, id]) => id)) }))`;

/** The checks to fork from a project's plan (`planScript`'s output): the requested
 * goals (every action, without goals) that no other requested one runs on its way.
 * Each runs its own prerequisites in its own Container, as a GitHub job does. A
 * rollback runs only inside its own action's run. Undefined when there is no plan,
 * or a check is no target `effect-ci run` can select (its action isn't exported). */
export const plannedChecks = (planned: unknown, goals: ReadonlyArray<string>): ReadonlyArray<PlannedCheck> | undefined => {
  const { plan, targets = {} } = (planned ?? {}) as { readonly plan?: { readonly plan?: { readonly nodes?: unknown } }; readonly targets?: Record<string, unknown> };
  const nodes = plan?.plan?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const byId = new Map<string, PlanNodeShape>();
  for (const node of nodes as ReadonlyArray<PlanNodeShape>) {
    if (typeof node?.id !== "string" || !Array.isArray(node.dependencies) || !Array.isArray(node.after)) return undefined;
    byId.set(node.id, node);
  }
  const names = new Map<string, string>();
  for (const [name, id] of Object.entries(targets))
    if (typeof id === "string" && targetName.test(name) && (!names.has(id) || name === id)) names.set(id, name);
  const closures = new Map<string, ReadonlySet<string>>();
  const closure = (id: string): ReadonlySet<string> => {
    let found = closures.get(id);
    if (found) return found;
    const seen = new Set<string>();
    const visit = (next: string) => {
      if (seen.has(next)) return;
      seen.add(next);
      for (const dependency of byId.get(next)?.dependencies ?? []) visit(dependency);
    };
    visit(id);
    closures.set(id, found = seen);
    return found;
  };
  const byName = new Map([...names].map(([id, name]) => [name, id] as const));
  const requested = (goals.length ? goals.map(goal => byName.get(goal) ?? goal) : [...byId.keys()])
    .filter(id => byId.has(id) && !byId.get(id)!.rollbackFor);
  const leaves = requested.filter(id => !requested.some(other => other !== id && closure(other).has(id)));
  if (!leaves.length || leaves.some(id => !names.has(id))) return undefined;
  const stepId = (id: string) => hostSteps.has(id) ? `${id} (check)` : id;
  return leaves.map(id => {
    const own = closure(id);
    const waits = new Set([...own].flatMap(node => byId.get(node)?.after ?? []).filter(node => !own.has(node)));
    const after = leaves.filter(other => other !== id && [...closure(other)].some(node => waits.has(node)));
    return { target: names.get(id)!, stepId: stepId(id), after: after.map(stepId), optional: byId.get(id)!.optional === true };
  });
};

/** Host chooses checkout/root; authored workflow discovery and execution happen
 * only in unprivileged workspaces through the same CLI used locally.
 *
 * With `containers`, the host runs each check: `project workflow` plans the project
 * in a Container (`effect-ci plan --format=json`) and each planned check runs in
 * its own Container from the run's image, with its own checkout, up to
 * `containers` at once. A plan the CLI can't make runs the whole workflow there,
 * as one action. Without `containers`, the whole workflow is one action. */
export function standaloneProgram(root: string, targets: ReadonlyArray<string> = [], workflow?: string, verbose?: 1 | 2, force?: true,
  trusted?: () => Promise<ReadonlyArray<TrustedEvidence>>, report?: (lines: string) => Promise<unknown>,
  options: { readonly containers?: number } = {}) {
  const relativePath = (value: string) => value.length <= 1024 && /^[a-zA-Z0-9_@./-]+$/.test(value) &&
    value.split("/").every(part => part !== "" && part !== "." && part !== "..");
  if ((root !== "." && !relativePath(root)) || (workflow !== undefined && workflow !== "." && !relativePath(workflow))) {
    throw new Error("Invalid project path");
  }
  // Validate even for direct workflow-binding callers, before touching a workspace.
  if (targets.length > 16 || new Set(targets).size !== targets.length ||
      targets.some(target => !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(target))) {
    throw new Error("Invalid project goals");
  }
  const checkout = CI.action(
    "checkout",
    () =>
      function* () {
        const source = yield* CI.Source;
        const workspace = yield* source.checkout;
        return workspace;
      },
  );
  /** The project's dependencies, installed from its lockfile, in this action's Container. */
  const install = (repository: CI.Workspace) => Effect.gen(function* () {
    const workspace = root === "." ? repository : repository.directory(root);
    const packageJson = yield* workspace.readFile("package.json");
    const own = packageJson === undefined ? undefined : yield* CI.packageManagerOf(workspace).pipe(Effect.orElseSucceed(() => undefined));
    if (own) return yield* workspace.exec(CI.lockedInstall[own], { cache: false });
    if (root === "." && packageJson !== undefined) return yield* workspace.exec(CI.lockedInstall[yield* CI.packageManagerOf(workspace)], { cache: false });
    // A subdirectory without its own lockfile installs from the repository root's
    // lockfile, as a root `pnpm install` on ubuntu-latest would give it. pnpm narrows
    // that to the project's workspace closure (`{dir}...`; a bare `./dir...` path
    // selector drops the dependencies) plus the root's own dependencies, which it
    // always links. A directory with no package.json resolves modules through the
    // root, so it gets the root's closure.
    if (root === "." || (yield* repository.readFile("package.json")) === undefined) return workspace;
    const manager = yield* CI.packageManagerOf(repository).pipe(Effect.orElseSucceed(() => undefined));
    if (!manager) return workspace;
    yield* repository.exec(manager !== "pnpm" ? CI.lockedInstall[manager]
      : `pnpm install --frozen-lockfile --filter '{${packageJson === undefined ? "." : `./${root}`}}...'`, { cache: false });
    return workspace;
  });
  // A push without an authored workflow runs the project's usual CI scripts.
  // `effect-ci run <script>` leaves an empty ci.ts discovery marker, which is
  // easy to commit; it authors nothing, so it still means "the usual scripts".
  const goalsOf = (workspace: CI.Workspace) => Effect.gen(function* () {
    const authored = (text: string | null | undefined) => typeof text === "string" && text.trim() !== "";
    if (targets.length || workflow || authored(yield* workspace.readFile(".cloudflare/ci/workflow.ts")) ||
        authored(yield* workspace.readFile(".cloudflare/ci/ci.ts"))) return targets;
    const manifest = yield* workspace.readFile("package.json");
    const scripts = manifest === undefined ? {} : (JSON.parse(manifest) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return ["check", "lint", "test", "build"].filter(name => typeof scripts[name] === "string");
  });
  // Explicit local execution cannot recurse into the host's remote endpoint.
  // Images built from Dockerfile.standalone carry the runtime; others have the
  // published CLI from the self-host's setup command. The host's own CLI runs,
  // not a project-installed effect-ci (EFFECT_CI_NO_LOCAL, see local-cli.ts).
  const cli = ["r='node /opt/effect-ci/src/hosted.ts'; [ -f /opt/effect-ci/src/hosted.ts ] || r='env HOME=/home/node EFFECT_CI_NO_LOCAL=1 effect-ci';",
    // A host deployed with EFFECT_CI_CLI_PACKAGE (testing an unreleased CLI) runs that build.
    "[ -z \"${EFFECT_CI_CLI_PACKAGE:-}\" ] || r=\"env HOME=/home/node EFFECT_CI_NO_LOCAL=1 npx --yes --package=$EFFECT_CI_CLI_PACKAGE effect-ci\";"];
  const flags = [...(workflow ? [`--workflow=${workflow}`] : []),
    // Its stderr logs return in this step's output, in order, on the remote event stream.
    ...(verbose === 2 ? ["-vv"] : verbose === 1 ? ["-v"] : []), ...(force ? ["--force"] : [])];
  // Whole-project runs report their passing checks for the host to sign (issueHostReceipts).
  // A monorepo project's run reports into the repository's own `.git`, above its directory.
  const reporting = report !== undefined && !targets.length && !force;
  const evidenceFile = root === "." ? hostEvidenceFile : `${root.split("/").map(() => "..").join("/")}/${hostEvidenceFile}`;

  /** Run `goals` with the CLI in `workspace`, answering approvals, and report its passing checks. */
  const runGoals = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean) => Effect.gen(function* () {
    // Evidence from receipts this host signed and verified. The CLI reads it once at
    // startup, before any project module, and reuses a `reuse: true` check only when
    // this checkout still has every input it names. A check's command is the same on
    // every commit (its supersede key), so it always names the file.
    const evidence = trusted && !force ? yield* Effect.promise(trusted) : undefined;
    const body = JSON.stringify(evidence ?? []);
    if (body.includes("EFFECT_CI_EOF")) throw new Error("Unexpected evidence");
    const named = evidence !== undefined && (check || evidence.length > 0);
    const writeEvidence = (target: CI.Workspace) => named
      ? target.exec(`cat > ${trustedEvidencePath} <<'EFFECT_CI_EOF'\n${body}\nEFFECT_CI_EOF`, { diagnostic: true })
      : Effect.succeed(target);
    yield* writeEvidence(workspace);
    // Approved gates answer only their own step (EFFECT_CI_APPROVAL_<STEP>=true).
    // A CLI that predates per-step decisions gets the run-wide EFFECT_CI_APPROVAL.
    // A check's first line names it: the branch coordinator labels its decisions with it.
    const command = (approved: ReadonlyArray<string>, legacy: boolean) => [...(check ? [`# effect-ci run ${goals.join(" ")}\n`] : []), ...cli,
      ...(reporting ? [`rm -f ${evidenceFile};`, `EFFECT_CI_HOST_EVIDENCE="$PWD/${evidenceFile}"`] : []),
      ...(named ? [`EFFECT_CI_TRUSTED_EVIDENCE=${trustedEvidencePath}`] : []),
      ...(check ? [checkRunMarker] : []),
      "EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1",
      ...approved.map(step => `${CIInternal.approvalEnvironmentName(step)}=true`),
      ...(legacy ? ["EFFECT_CI_APPROVAL=approved"] : []),
      "$r run", ...goals, ...flags,
      "--format=text"].join(" ");
    // The project's workflow asked CI.Approval, which the workspace CLI cannot
    // answer. The host asks its own approval (the run's event stream, so
    // `effect-ci push` can prompt; the approval route; Slack), like a GitHub
    // environment gate. The workspace is checkpointed so no container is held
    // while it waits, and restored to run again with that one step approved.
    // Rejection fails the run.
    const attempt = (target: CI.Workspace, approved: ReadonlyArray<string>, legacy: boolean): Effect.Effect<CI.Workspace, unknown, any> =>
      target.exec(command(approved, legacy)).pipe(Effect.catchIf(
        (error): error is CI.CommandError => error instanceof CI.CommandError && error.exitCode === approvalExitCode &&
          approvalRequestOf(error) !== undefined,
        error => Effect.gen(function* () {
          const request = approvalRequestOf(error)!;
          if (approved.length >= maxApprovals || approved.includes(request.stepId) || (legacy && request.legacy))
            return yield* Effect.fail(error);
          // The container may stop while the run waits; keep the installed checkout.
          const saved = yield* target.checkpoint(`awaiting approval ${approved.length + 1}`);
          const approval = yield* CI.Approval;
          yield* approval.request({
            id: request.stepId,
            title: request.title,
            summary: request.summary,
            ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
            ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
          });
          const restored = yield* saved.restore();
          yield* writeEvidence(restored);
          return yield* attempt(restored, [...approved, request.stepId], legacy || request.legacy);
        }),
      ));
    const passed = yield* attempt(workspace, [], false);
    if (reporting) {
      // A workspace reads only below itself: read from the repository root.
      const base = root === "." ? passed.cwd : passed.cwd.slice(0, -(root.length + 1));
      const repository = root === "." ? passed : passed.kind === "remote"
        ? CI.Workspace.remote(passed.id!, base, passed.revision) : CI.Workspace.local(base);
      const lines = yield* repository.readFile(hostEvidenceFile).pipe(Effect.orElseSucceed(() => undefined));
      if (lines) yield* Effect.promise(() => report!(lines));
    }
    return passed;
  });

  const fanOut = options.containers !== undefined;
  /** Plans the project here; a plan the CLI can't make (an older CLI, a broken
   * workflow) runs the whole workflow here instead, so its error is the one shown. */
  const project = CI.action<{ readonly checks?: ReadonlyArray<PlannedCheck> }>("project workflow", () => function* () {
    const repository = yield* checkout();
    if (fanOut && (yield* CI.executionMode) === "plan")
      // The Worker's own plan can't see the project's checks: a stand-in marks the
      // checkout as forked. Each check checks the commit out in its own Container.
      return { checks: [{ target: "planned checks", stepId: "planned checks", after: [], optional: false }] };
    const workspace = yield* install(repository);
    const goals = yield* goalsOf(workspace);
    if (fanOut) {
      // The plan goes in the repository's own `.git`, above a monorepo project's directory.
      const written = root === "." ? planFile : `${root.split("/").map(() => "..").join("/")}/${planFile}`;
      const planFlags = flags.filter(flag => flag.startsWith("--workflow")).join(" ");
      yield* workspace.exec([...cli, `rm -f ${written};`, `R="$r" GOALS='${goals.join(" ")}' FLAGS='${planFlags}'`,
        `node --input-type=module > ${written} <<'EFFECT_CI_PLAN' || true\n${planScript}\nEFFECT_CI_PLAN`].join(" "), { cache: false });
      const text = yield* repository.readFile(planFile).pipe(Effect.orElseSucceed(() => undefined));
      let plan: unknown;
      try { plan = text ? JSON.parse(text) : undefined; } catch { plan = undefined; }
      const checks = plannedChecks(plan, goals);
      if (checks?.length) return { checks };
    }
    yield* runGoals(workspace, goals, false);
    return {};
  });
  /** One planned check, in its own Container: a fresh checkout of the commit in the
   * run's image, its install, then `effect-ci run <target>`. */
  const checks = new Map<string, () => Effect.Effect<unknown, unknown, any>>();
  const checkAction = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): (() => Effect.Effect<unknown, unknown, any>) => {
    let action = checks.get(check.stepId);
    if (action) return action;
    const step = CI.action<{ readonly check: string }>(check.stepId, () => function* () {
      for (const before of check.after) {
        const previous = all.get(before);
        if (previous) yield* checkAction(previous, all)();
      }
      const repository = yield* checkout();
      if ((yield* CI.executionMode) === "plan") return { check: check.target };
      yield* runGoals(yield* install(repository), [check.target], true);
      return { check: check.target };
    });
    action = check.optional ? () => CI.optional(step()) : step;
    checks.set(check.stepId, action);
    return action;
  };
  return {
    workflow: CI.workflow("hosted-ci", function* () {
      const planned = yield* project();
      if (!planned.checks) return;
      const all = new Map(planned.checks.map(check => [check.stepId, check] as const));
      // Every check runs to its end, as GitHub runs every job: a failed or cancelled
      // check doesn't stop the others (a newer commit's run may be waiting for one).
      // Then the run fails with the first check that failed.
      yield* Effect.forEach(planned.checks, check => Effect.exit(checkAction(check, all)()),
        { concurrency: Math.max(1, options.containers ?? defaultRunContainers), discard: true });
      yield* Effect.forEach(planned.checks, check => checkAction(check, all)(), { discard: true });
    }),
  };
}
