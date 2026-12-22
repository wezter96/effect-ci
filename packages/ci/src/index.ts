import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import * as Cache from "effect/Cache"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Semaphore from "effect/Semaphore"
import * as Supersede from "./supersede.ts"
import * as Trace from "./trace.ts"
import * as Context from "effect/Context"
import type { RuntimeObservers } from "./observers.ts"
import { boundedCommandOutput, type CommandDiagnostics } from "./command-diagnostics.ts"
import {
  actionFactories, approvalEnvironmentName, approvalRequestMarker, CommandCheckpointError, CommandExecutionError,
  formatCondition, formatPlan, dockerfileImageName, ImageRequiredError, isAction, matchesCondition, packageCacheEnvironment, planRerun,
  TraceBinary, VitePlusAvailable, WorkflowPlanError,
} from "./internal.ts"
import { makeSourceQueries, type SourceComparison, type SourceChanges, type SourceQueries } from "./source-changes.ts"
import { makeDemandOrder } from "./demand-order.ts"
import { pathPatterns } from "./paths.ts"
import { makeTurboToolchain } from "./turbo.ts"
import { cacheLog, packageScript, untracedHits } from "./vite-plus.ts"

class WorkflowOperationError extends Error {
  readonly _tag = "WorkflowOperationError"
  static from(cause: unknown): WorkflowOperationError {
    return new WorkflowOperationError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

const isTaggedError = (error: unknown): error is Error & { readonly _tag: string } =>
  error instanceof Error && "_tag" in error && typeof error._tag === "string"
export { SourceComparison, SourceChanges } from "./source-changes.ts"
export type { SourceQueries } from "./source-changes.ts"
export { type RuntimeObservation, type RuntimeObserver, type RuntimeObservers, type ObservationReceipt } from "./observers.ts"
export type { CommandDiagnostics } from "./command-diagnostics.ts"

export type WorkflowDuration =
  | number
  | `${number} ${"second" | "minute" | "hour" | "day" | "week"}${"s" | ""}`

export interface WorkflowStepConfig {
  readonly retries?: {
    readonly limit: number
    readonly delay: WorkflowDuration
    readonly backoff?: "constant" | "linear" | "exponential"
  }
  readonly timeout?: WorkflowDuration
  /**
   * Put native durability around each command instead of the complete action
   * body. Use this for a command-only action when losing a long-lived outer
   * action acknowledgement would also hide the command's durable result.
   */
  readonly checkpoint?: "action" | "command"
}

export type StepOptions = WorkflowStepConfig

/**
 * `inputs` (the default): reuse a pass whenever the files and env vars its traced commands
 * read are unchanged, on any commit, so it survives rebases and squashes.
 * `commit`: reuse a pass only for the same commit.
 */
export type CheckReuseScope = "commit" | "inputs"

export interface CheckReuse {
  readonly scope?: CheckReuseScope
  /**
   * `false`: never reuse a pass an agent reported. A host reuses only its own runs'
   * receipts and no agent submits evidence, so the host already behaves this way;
   * existing workflows that set it keep working.
   */
  readonly agents?: false
}

export interface CheckOptions extends StepOptions {
  /** Allow a trusted runner to reuse this side-effect-free check. `true` reuses by inputs. */
  readonly reuse?: true | CheckReuse
}

/** How a tool can report what a command read. Vite+ traces the files a task reads with fspy. */
export interface CommandTrace {
  readonly tool: "vite-plus"
  /** The task or package.json script `vp run --cache` ran. */
  readonly task: string
}

export interface ExecOptions {
  readonly trace?: CommandTrace
  /** A read-only command that only describes the step, such as a cache dry run.
   * It runs every time and never makes a reused check count as executed. */
  readonly diagnostic?: boolean
  /**
   * With Vite+, `true` (the default) runs the command as a cached Vite+ task, like `run`
   * caches package.json scripts. A cache hit replays the output and restores the files the
   * command wrote, without running it. Set `false` for commands whose effect is outside the
   * workspace, such as deploys, installs and pushes. `effect-ci run --force` runs every command.
   * Ignored without Vite+, without a package.json and installed node_modules in the workspace,
   * when the workspace has its own `vite.config.js`, or in a check reused by commit.
   */
  readonly cache?: boolean
  /** The command a plan shows instead. Set by `workspace.exec` with Vite+. */
  readonly [displayedCommand]?: string
  readonly [literalCmd]?: string
}

const displayedCommand: unique symbol = Symbol("effect-ci/displayedCommand")
const literalCmd: unique symbol = Symbol("effect-ci/literalCmd")

type InternalStepOptions = StepOptions & Pick<CheckOptions, "reuse">

export interface ActionOptions extends StepOptions {
  /**
   * Reverses external state introduced by this action. Rollbacks run after the
   * action exhausts its retries, then unwind in reverse completion order.
   */
  readonly rollback?: ActionTarget
}

export type WorkflowBody<A> =
  | Effect.Effect<A, any, any>
  | (() =>
      | A
      | Generator<any, A, any>
      | Effect.Effect<A, any, any>
      | Promise<A>)

type StepBody<A> = WorkflowBody<A>

export type ActionHandler<Args extends ReadonlyArray<unknown>, A> = (...args: Args) =>
  | Generator<any, A, any>
  | Effect.Effect<A, any, any>
  | Promise<A>

export type ActionConstruction<Args extends ReadonlyArray<unknown>, A> =
  WorkflowBody<ActionHandler<Args, A>>

/** An action factory that can be exposed as a zero-argument CLI target. */
export type ActionTarget = () => Effect.Effect<unknown, unknown, any>

interface StepDefinition<A = unknown> {
  readonly identity?: object
  readonly id: string
  readonly body: Effect.Effect<A, unknown, Runtime | CurrentStep>
  readonly prepare?: Effect.Effect<Effect.Effect<A, unknown, any>, unknown, any>
  readonly options: InternalStepOptions
  readonly rollback?: {
    readonly id: string
    readonly effect: Effect.Effect<unknown, unknown, any>
  }
}

export interface PlannedCommand {
  readonly command: string
  readonly cwd: string
}

export interface PlanNode {
  readonly id: string
  readonly after: ReadonlyArray<string>
  readonly dependencies: ReadonlyArray<string>
  readonly commands: ReadonlyArray<PlannedCommand>
  readonly condition?: Condition
  /** This node runs only after the referenced node exhausts its retry policy. */
  readonly rollbackFor?: string
  readonly approval?: ApprovalRequest
  readonly artifacts: ReadonlyArray<{
    readonly direction: "publish" | "restore"
    readonly name: string
    readonly paths: ReadonlyArray<string>
  }>
  readonly optional: boolean
  readonly options: InternalStepOptions
  /** Secret names required by the step. Values are never part of the plan. */
  readonly secrets: ReadonlyArray<string>
  readonly status:
    | "planned"
    | "queued"
    | "running"
    | "complete"
    | "reused"
    | "verified"
    | "warning"
    | "failed"
    | "skipped"
}

export interface WorkflowPlan {
  readonly workflowId: string
  readonly environment: string
  readonly mode: "plan" | "execute"
  readonly nodes: ReadonlyArray<PlanNode>
}

export interface WorkflowRerunPlan {
  readonly requested: ReadonlyArray<string>
  readonly rerun: ReadonlyArray<string>
  readonly reuse: ReadonlyArray<string>
}

export interface WorkflowAttempt {
  readonly id: string
  readonly number: number
  readonly workflowId: string
  readonly previousAttemptId?: string
  readonly requested: ReadonlyArray<string>
  readonly plan: WorkflowPlan
  readonly outputs: Readonly<Record<string, unknown>>
  readonly conclusion: "success" | "failure"
  readonly startedAt: string
  readonly completedAt: string
}

export interface WorkflowRerun {
  readonly previous: WorkflowAttempt
  readonly steps: ReadonlyArray<string>
}

export type RuntimeEvent =
  | {
      readonly type: "approval.requested"
      readonly workflowId: string
      readonly stepId: string
      readonly requestId: string
      readonly approval: ApprovalRequest
      readonly timestamp: string
    }
  | {
      readonly type: "approval.resolved"
      readonly workflowId: string
      readonly stepId: string
      readonly requestId: string
      readonly decision: ApprovalDecision
      readonly actor?: string
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.started"
      readonly workflowId: string
      readonly environment: string
      readonly mode: WorkflowPlan["mode"]
      readonly timestamp: string
    }
  | {
      readonly type: "dependency.added"
      readonly workflowId: string
      readonly stepId: string
      readonly dependency: string
      readonly timestamp: string
    }
  | {
      readonly type: "step.status"
      readonly workflowId: string
      readonly stepId: string
      readonly status: PlanNode["status"]
      readonly optional: boolean
      readonly timestamp: string
    }
  | {
      readonly type: "step.command.failed"
      readonly workflowId: string
      readonly stepId: string
      readonly diagnostics: CommandDiagnostics
      readonly timestamp: string
    }
  | {
      readonly type: "step.command.unavailable"
      readonly workflowId: string
      readonly stepId: string
      readonly stage: "container-execution" | "checkpoint-ack"
      readonly timestamp: string
    }
  | {
      readonly type: "step.output"
      readonly workflowId: string
      readonly stepId: string
      readonly stream: "stdout" | "stderr"
      readonly text: string
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.plan"
      readonly workflowId: string
      readonly plan: WorkflowPlan
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.completed"
      readonly workflowId: string
      readonly conclusion: "success" | "failure"
      readonly timestamp: string
    }

interface RuntimeNode {
  readonly id: string
  readonly artifacts: Array<{
    readonly direction: "publish" | "restore"
    readonly name: string
    readonly paths: ReadonlyArray<string>
  }>
  readonly commands: Array<PlannedCommand>
  approval?: ApprovalRequest
  condition?: Condition
  rollbackFor?: string
  readonly secrets: Set<string>
  executedCommands: number
  verifiedCommands: number
  status: PlanNode["status"]
}

/** @internal Runtime service shape; exported only so declarations can name it. */
export interface RuntimeShape {
  readonly definitions: Map<string, StepDefinition>
  readonly ci: boolean
  readonly workflowId: string
  readonly mode: WorkflowPlan["mode"]
  readonly force: boolean
  readonly nodes: Map<string, RuntimeNode>
  readonly afterEdges: Set<string>
  readonly edges: Set<string>
  readonly optionalSteps: Set<string>
  readonly outputs: Map<string, unknown>
  readonly cache: Cache.Cache<string, unknown, unknown, Runtime>
  readonly addDependency: (parent: string, child: string) => Effect.Effect<void>
  /** Records that `parent`'s current sequence yields `child`: a dependency, and an order after what it yielded before. */
  readonly demand: (parent: string, child: string) => Effect.Effect<void>
  /** Runs the workflow body as the root sequence of demands. */
  readonly root: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly markOptional: (stepId: string) => Effect.Effect<void>
  readonly skip: (stepId: string, condition: Condition) => Effect.Effect<void>
  readonly registerRollback: (
    primaryId: string,
    rollbackId: string,
    rollback: Effect.Effect<unknown, unknown, any>,
  ) => Effect.Effect<void, unknown, any>
  readonly unwind: (original: unknown) => Effect.Effect<undefined, RollbackError>
  readonly requireSecret: (stepId: string, name: string) => Effect.Effect<void>
  readonly recordArtifact: (
    stepId: string,
    artifact: {
      readonly direction: "publish" | "restore"
      readonly name: string
      readonly paths: ReadonlyArray<string>
    },
  ) => Effect.Effect<void>
  readonly recoverOptional: (stepId: string) => Effect.Effect<boolean>
  readonly execute: (
    stepId: string,
    workspace: Workspace,
    command: string,
    options?: ExecOptions,
  ) => Effect.Effect<Workspace, CommandFailure>
  readonly readFile: (
    stepId: string,
    workspace: Workspace,
    path: string,
  ) => Effect.Effect<string | undefined, unknown>
  readonly exists: (
    stepId: string,
    workspace: Workspace,
    path: string,
  ) => Effect.Effect<boolean, unknown>
  readonly changed: (stepId: string, workspace: Workspace, patterns: string | ReadonlyArray<string>) => Effect.Effect<boolean, unknown>
  readonly checkpoint: (
    stepId: string,
    workspace: Workspace,
    name: string,
  ) => Effect.Effect<WorkspaceCheckpoint, unknown>
  readonly restore: (
    stepId: string,
    checkpoint: WorkspaceCheckpoint,
  ) => Effect.Effect<Workspace, unknown>
  readonly requestApproval: (
    stepId: string,
    request: ApprovalRequest,
  ) => Effect.Effect<ApprovalResult, ApprovalError>
}

const eventFileDescriptor = Number(process.env.EFFECT_CI_EVENT_FD)

export type RuntimeEventHandler = (event: RuntimeEvent) => void | Promise<void>
export type WorkflowAttemptHandler = (attempt: WorkflowAttempt) => void | Promise<void>

const writeEvent = (event: RuntimeEvent): void => {
  if (!Number.isInteger(eventFileDescriptor)) return
  writeSync(eventFileDescriptor, `${JSON.stringify(event)}\n`)
}

const makeEventEmitter = (handler?: RuntimeEventHandler, observers?: RuntimeObservers) =>
  (event: RuntimeEvent): Effect.Effect<void> => Effect.promise(async () => {
    writeEvent(event)
    await handler?.(event)
    await observers?.publish(event)
  })

const publishAttempt = (
  handler: WorkflowAttemptHandler | undefined,
  attempt: WorkflowAttempt,
): Effect.Effect<void> => Effect.promise(async () => {
  await handler?.(attempt)
})

class Runtime extends Context.Service<Runtime, RuntimeShape>()(
  "@effect-ci/Runtime",
) {}

class CurrentStep extends Context.Service<CurrentStep, string>()(
  "@effect-ci/CurrentStep",
) {}

/** One-based attempt supplied by the local or durable policy interpreter. */
export class Attempt extends Context.Service<Attempt, number>()("@effect-ci/Attempt") {}

/** Capability-backed actions must be able to declare dependencies without executing during planning. */
export const executionMode = Effect.gen(function* () {
  return (yield* Runtime).mode
})

/** Whether this run skips cache reuse, so toolchains can bypass their own caches too. */
export const forced = Effect.gen(function* () {
  return (yield* Runtime).force
})
class PolicyBody extends Context.Service<PolicyBody, boolean>()("@effect-ci/PolicyBody") {}

export interface ActionExecutionResult {
  readonly value: unknown
  readonly commands: ReadonlyArray<PlannedCommand>
  readonly events?: ReadonlyArray<RuntimeEvent>
  readonly metadata?: Pick<PlanNode, "artifacts" | "secrets" | "approval">
}

/** Runner boundary for a policy-bearing leaf body, after dependencies resolve. */
export interface ActionExecutor {
  readonly execute: (request: {
    readonly stepId: string
    readonly options: WorkflowStepConfig
    readonly run: (attempt: number) => Effect.Effect<ActionExecutionResult, unknown, any>
  }) => Effect.Effect<ActionExecutionResult, unknown, any>
}

export class CommandError extends Error {
  readonly _tag = "CommandError"
  readonly stepId: string
  readonly command: string
  readonly cwd: string
  readonly exitCode: number
  readonly details: string | undefined
  readonly output: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean } | undefined

  constructor(
    stepId: string,
    command: string,
    cwd: string,
    exitCode: number,
    details?: string,
    output?: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean },
  ) {
    super(`Command failed (${exitCode}): ${command}${details ? `\n${details}` : ""}`)
    this.stepId = stepId
    this.command = command
    this.cwd = cwd
    this.exitCode = exitCode
    this.details = details
    this.output = output
  }
}

export type CommandFailure = CommandError | CommandCheckpointError | CommandExecutionError

export interface ApprovalRequest {
  readonly title: string
  readonly summary: string
  /** Distinguishes several approvals one action requests; part of the request id. */
  readonly id?: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
}

export type ApprovalDecision = "approved" | "rejected"

export interface ApprovalResult {
  readonly decision: ApprovalDecision
  readonly actor?: string
}

export interface ApprovalRuntimeRequest extends ApprovalRequest {
  readonly requestId: string
  readonly stepId: string
  readonly workflowId: string
}

export interface ApprovalHandler {
  readonly request: (
    request: ApprovalRuntimeRequest,
  ) => Effect.Effect<ApprovalResult, unknown>
}

export class ApprovalError extends Error {
  readonly _tag = "ApprovalError"
  readonly stepId: string
  readonly decision: "rejected" | "unavailable"

  constructor(
    stepId: string,
    decision: "rejected" | "unavailable",
    message: string,
  ) {
    super(message)
    this.stepId = stepId
    this.decision = decision
  }
}

export class SecretError extends Error {
  readonly _tag = "SecretError"
  readonly secret: string

  constructor(secret: string, message = `Missing required secret: ${secret}`) {
    super(message)
    this.secret = secret
  }
}

export class ImageNotFoundError extends Error {
  readonly _tag = "ImageNotFoundError"
  readonly dockerfile: string

  constructor(dockerfile: string) {
    super(`CI.image: no Dockerfile at ${dockerfile}. Name it relative to the workflow file: ` +
      `CI.image(new URL("./Dockerfile", import.meta.url))`)
    this.dockerfile = dockerfile
  }
}

/** Run this workflow in a container built from `dockerfile`, like `runs-on` or
 * a job `container:`. Name it relative to the workflow file, so the path is
 * checked and never guessed: `CI.image(new URL("./Dockerfile", import.meta.url))`.
 * A missing Dockerfile fails the workflow when it plans, locally too.
 *
 * The image is named after the Dockerfile and the files its `COPY`/`ADD` read
 * from its directory, the build context (`imageName`). A host
 * picks the machine before project code runs, so a run that started elsewhere
 * fails here at once, and the host runs it again in that image, building it
 * first, in the run, when it lacks it. A local run uses your machine. */
export const image = (dockerfile: URL): Effect.Effect<void, ImageRequiredError | ImageNotFoundError> => Effect.suspend((): Effect.Effect<void, ImageRequiredError | ImageNotFoundError> => {
  const path = dockerfile.protocol === "file:" ? fileURLToPath(dockerfile) : undefined
  if (!path || !existsSync(path)) return Effect.fail(new ImageNotFoundError(path ?? dockerfile.href))
  const current = process.env.EFFECT_CI_IMAGE
  if (current === undefined) return Effect.void
  const name = dockerfileImageName(path)
  return current === name ? Effect.void
    : Effect.fail(new ImageRequiredError(relative(realpathSync(process.cwd()), realpathSync(path)), name, current))
})

export interface SecretResolver {
  readonly resolve: (
    name: string,
  ) => Effect.Effect<Redacted.Redacted<string>, SecretError>
}

class SecretStore extends Context.Service<SecretStore, SecretResolver>()(
  "@effect-ci/SecretStore",
) {}

/** Names and values `CI.secret` declared or resolved in this process. A name
 * marked here leaves the environment local commands inherit, and its value is
 * scrubbed from their output: an environment variable is only a secret once
 * `CI.secret` asks for it. */
const markedSecrets = { names: new Set<string>(), values: new Set<string>() }

/** Replace every resolved secret value in `text` (values under 4 characters are not scrubbed). */
export const scrubSecrets = (text: string, values: Iterable<string> = markedSecrets.values): string => {
  let result = text
  for (const value of [...values].sort((a, b) => b.length - a.length))
    if (value.length >= 4) result = result.replaceAll(value, "[redacted]")
  return result
}

/**
 * Declares and resolves a secret without making its value plan-serializable.
 * Runners may back this with environment variables, Varlock, Cloudflare's
 * secret store, or an RPC capability that never enters the workload container.
 */
export const secret = (
  name: string,
): Effect.Effect<Redacted.Redacted<string>, SecretError, Runtime | CurrentStep | SecretStore> => {
  if (!name.trim()) throw new Error("CI secret name cannot be empty")

  return Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    yield* runtime.requireSecret(stepId, name)
    markedSecrets.names.add(name)

    if (runtime.mode === "plan") {
      return Redacted.make("", { label: name })
    }

    const store = yield* SecretStore
    return yield* store.resolve(name).pipe(Effect.tap(value => Effect.sync(() => {
      markedSecrets.values.add(Redacted.value(value))
    })))
  })
}

export class RollbackError extends Error {
  readonly _tag = "RollbackError"
  readonly stepId: string
  readonly original: unknown
  readonly rollback: unknown

  constructor(
    stepId: string,
    original: unknown,
    rollback: unknown,
  ) {
    super(`Rollback for ${stepId} failed after the original action failed`, {
      cause: new AggregateError([original, rollback]),
    })
    this.stepId = stepId
    this.original = original
    this.rollback = rollback
  }
}

export interface ApprovalService {
  readonly request: (
    request: ApprovalRequest,
  ) => Effect.Effect<ApprovalResult, ApprovalError, Runtime | CurrentStep>
}

export class Approval extends Context.Service<Approval, ApprovalService>()(
  "@effect-ci/Approval",
) {}

export type WorkspaceKind = "local" | "remote"

export class Workspace {
  readonly cwd: string
  readonly kind: WorkspaceKind
  readonly id: string | undefined
  readonly revision: WorkspaceCheckpointHandle | undefined

  private constructor(
    cwd: string,
    kind: WorkspaceKind,
    id?: string,
    revision?: WorkspaceCheckpointHandle,
  ) {
    this.cwd = cwd
    this.kind = kind
    this.id = id
    this.revision = revision
  }

  static local(cwd: string): Workspace {
    return new Workspace(cwd, "local")
  }

  static remote(
    id: string,
    cwd: string,
    revision?: WorkspaceCheckpointHandle,
  ): Workspace {
    return new Workspace(cwd, "remote", id, revision)
  }

  withRevision(revision: WorkspaceCheckpointHandle): Workspace {
    return new Workspace(this.cwd, this.kind, this.id, revision)
  }

  directory(path: string): Workspace {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`Workspace directory must be relative: ${path}`)
    }

    return new Workspace(join(this.cwd, path), this.kind, this.id, this.revision)
  }

  exec(command: string, options?: ExecOptions): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> {
    const workspace = this
    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep
      // A check reused by commit is signed for the exact command on a clean checkout. Vite+ would
      // change the command and, for an ad-hoc task, write a vite.config.js that dirties the checkout.
      const reuse = runtime.definitions.get(stepId)?.options.reuse
      const reusedByCommit = typeof reuse === "object" && reuse.scope === "commit"
      const cacheable = options?.cache !== false && !options?.diagnostic && !options?.trace && !reusedByCommit &&
        workspace.kind === "local"
      const tracer = cacheable ? (yield* TraceBinary)() : undefined
      // fspy can't trace inside a trace (on Linux at all; Vite+ 1.9 and earlier anywhere), so an
      // effect-ci started by a traced command runs its commands uncached instead of failing.
      if (cacheable && Trace.insideTrace(tracer)) {
        yield* Effect.logInfo(`${command}: ${Trace.nestedTraceNote}`)
        return yield* runtime.execute(stepId, workspace, command, options)
      }
      // A Vite+ project caches with Vite+, whose own fspy can't run inside ours (vite-plus 1.9 and earlier).
      if (cacheable && (yield* VitePlusAvailable)(workspace)) return yield* vitePlusExec(workspace, command)
      if (tracer) return yield* traceExec(workspace, command, tracer)
      return yield* runtime.execute(stepId, workspace, command, options)
    })
  }

  readFile(path: string): Effect.Effect<string | undefined, unknown, Runtime | CurrentStep> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      return Effect.fail(new WorkflowOperationError(`Workspace path must be relative: ${path}`))
    }

    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      return yield* runtime.readFile(stepId, workspace, path)
    })
  }

  exists(path: string): Effect.Effect<boolean, unknown, Runtime | CurrentStep> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      return Effect.fail(new WorkflowOperationError(`Workspace path must be relative: ${path}`))
    }

    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      return yield* runtime.exists(stepId, workspace, path)
    })
  }

  checkpoint(name: string): Effect.Effect<WorkspaceCheckpoint, unknown, Runtime | CurrentStep> {
    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      return yield* runtime.checkpoint(stepId, workspace, name)
    })
  }

  /** Compare deployable bytes against the host-selected successful baseline.
   * Without a provider or complete knowledge, run work rather than skip it.
   */
  changed(patterns: string | ReadonlyArray<string>): Effect.Effect<boolean, unknown, Runtime | CurrentStep> {
    const workspace = this
    return Effect.gen(function* () {
      return yield* (yield* Runtime).changed(yield* CurrentStep, workspace, patterns)
    })
  }

}

export interface WorkspaceCheckpointHandle {
  readonly provider: string
  readonly value: unknown
}

export class WorkspaceCheckpoint {
  readonly name: string
  readonly workspace: Workspace
  readonly handle: WorkspaceCheckpointHandle

  constructor(
    name: string,
    workspace: Workspace,
    handle: WorkspaceCheckpointHandle,
  ) {
    this.name = name
    this.workspace = workspace
    this.handle = handle
  }

  restore(): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> {
    const checkpoint = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      return yield* runtime.restore(stepId, checkpoint)
    })
  }
}

/** A runner-owned, restorable filesystem result. */
export class WorkspaceArtifact {
  readonly name: string
  readonly paths: ReadonlyArray<string>
  readonly checkpoint: WorkspaceCheckpoint

  constructor(
    name: string,
    paths: ReadonlyArray<string>,
    checkpoint: WorkspaceCheckpoint,
  ) {
    this.name = name
    this.paths = paths
    this.checkpoint = checkpoint
  }
}

const validateArtifact = (
  name: string,
  paths: ReadonlyArray<string>,
): void => {
  if (!name.trim()) throw new Error("CI artifact name cannot be empty")
  if (paths.length === 0) throw new Error("CI artifact requires at least one path")

  for (const path of paths) {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`CI artifact path must be repository-relative: ${path}`)
    }
  }
}

export const Artifact = {
  publish: (
    workspace: Workspace,
    options: { readonly name: string; readonly paths: ReadonlyArray<string> },
  ): Effect.Effect<WorkspaceArtifact, unknown, Runtime | CurrentStep> => {
    validateArtifact(options.name, options.paths)

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep
      yield* runtime.recordArtifact(stepId, {
        direction: "publish",
        name: options.name,
        paths: options.paths,
      })
      const checkpoint = yield* workspace.checkpoint(`artifact:${options.name}`)

      return new WorkspaceArtifact(options.name, [...options.paths], checkpoint)
    })
  },
  restore: (
    artifact: WorkspaceArtifact,
  ): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    yield* runtime.recordArtifact(stepId, {
      direction: "restore",
      name: artifact.name,
      paths: artifact.paths,
    })

    return yield* artifact.checkpoint.restore()
  }),
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const shellWord = (value: string) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value)

// Prefer the project's own vp, which matches its vite-plus and cache format; fall back to the global one.
const vp = `PATH="$PWD/node_modules/.bin:$PATH" vp`

/**
 * Runs a script or Vite+ task with `vp run -v`. A dry run first logs whether each step would
 * hit the cache, and every change behind a miss; at Debug, also the cached run's inputs and
 * outputs. A forced run (`effect-ci run --force`) adds `--no-cache`, so every step runs.
 */
const vitePlusRun = (
  workspace: Workspace,
  name: string,
  cache: boolean,
  // For a `workspace.exec` command: what the plan shows.
  adHoc?: { readonly command: string },
): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
  let noCache = (yield* forced) ? " --no-cache" : cache ? " --cache" : ""
  let traced = !(yield* forced)
  if ((yield* executionMode) === "execute") {
    // Always -vv: the cached run's inputs show whether its trace can be trusted.
    // In node_modules, so the plan is never an input of the task it describes.
    // One file per task, so parallel steps never read each other's plan.
    const file = `node_modules/.effect-ci-vite-plus-run-plan-${name.replaceAll(/[^\w-]/g, "_")}.json`
    const dryRun = `${vp} run --dry-run --json${noCache} -vv ${shellQuote(name)}`
    // A workspace.exec command is local, and its plan shows only the command itself.
    const body = adHoc ? yield* Effect.tryPromise(async () => (await promisify(execFile)("sh", ["-c", dryRun], {
      cwd: workspace.cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      env: (({ EFFECT_CI_EVENT_FD: _eventPipe, ...env }) => env)(process.env),
    })).stdout)
      : yield* workspace.exec(`mkdir -p node_modules && ${dryRun} > ${file}`, { diagnostic: true })
        .pipe(Effect.andThen(workspace.readFile(file)))
    if (body === undefined) return yield* Effect.fail(new WorkflowOperationError(`Vite+ wrote no run plan to ${file}`))
    const lines = yield* Effect.try({ try: () => cacheLog(body), catch: WorkflowOperationError.from }).pipe(
      // Log which vp ran: a stale global one is the usual cause of an unreadable plan.
      Effect.tapError(() => workspace.exec(`PATH="$PWD/node_modules/.bin:$PATH"; command -v vp; vp --version`,
        { diagnostic: true, cache: false }).pipe(Effect.ignore)),
      Effect.mapError(error => new WorkflowOperationError(`${error.message}. effect-ci runs node_modules/.bin/vp, else the global vp, ` +
        "and needs Vite+ 1.8 or later; the diagnostic log shows which vp ran", { cause: error })))
    for (const line of lines) yield* line.level === "Info" ? Effect.logInfo(line.message) : Effect.logDebug(line.message)
    const untraced = traced ? untracedHits(body) : []
    if (untraced.length > 0) {
      // fspy can miss every read of some tools (TypeScript 7.0's `tsc` on macOS), so a hit that read no project
      // files may be stale: run without the cache. Vite+ has no public way to drop one task's entry, and a run
      // with --no-cache records nothing, so the entry stays until `vp cache clean`: the warning says so.
      // A command such as `echo` reads no files by design, so only a script's trace is suspicious.
      const message = `vite+ ${untraced.join(", ")}: the cached run read no project files, so running without the cache. ` +
        "Once Vite+ can trace the tool (TypeScript 7.1 or later for `tsc` on macOS), run `vp cache clean` once to cache it again"
      yield* Effect.logWarning(message)
      noCache = " --no-cache"
      traced = false
    }
  }
  const run = (flags: string, trace: boolean) => workspace.exec(`${vp} run -v${flags} ${shellQuote(name)}`, {
    ...(trace ? { trace: { tool: "vite-plus", task: name } } : { cache: false }),
    ...(adHoc ? { [displayedCommand]: adHoc.command } : {}),
  })
  if (!adHoc || noCache === " --no-cache") return yield* run(noCache, traced)
  // A cached `vp run` or `vpr` started inside a traced task can't spawn its own task on macOS
  // (Vite+ 1.8). Rerun the command untraced: the nested run still caches, and only the work
  // before it repeats.
  return yield* run(noCache, traced).pipe(Effect.catchIf(error =>
    error instanceof CommandError && Trace.vitePlusNestedSpawn
      .test(`${error.output?.stdout}${error.output?.stderr}`),
    () => Effect.logWarning(`vite+ ${adHoc.command}: Vite+ can't trace a command that starts another cached \`vp run\`, so running it without the cache`)
        .pipe(Effect.andThen(run(" --no-cache", false)))))
})

/**
 * Runs a command under fspy and caches it by the files it touched (see trace.ts). A hit restores
 * the files the command wrote and replays its output instead of running it.
 */
const traceExec = (workspace: Workspace, command: string, tracer: string): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    if ((yield* executionMode) !== "execute") return yield* workspace.exec(command, { cache: false })
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    const root = Trace.cacheRoot(workspace.cwd)
    const cwd = realpathSync(workspace.cwd)
    const { EFFECT_CI_EVENT_FD: _eventPipe, ...env } = process.env
    const key = Trace.traceKey(root, cwd, command, env)
    const base = join(Trace.cacheDirectory(root), key)
    const shown = { cache: false, [displayedCommand]: command } as const
    const record = (yield* forced) ? undefined : Trace.readRecord(root, key)
    const changed = record && Trace.changedInput(root, record)
    if (record && changed === undefined) {
      yield* Effect.logInfo(`${command}: cache hit, replaying`)
      Trace.restoreOutputs(root, record)
      return yield* runtime.execute(stepId, workspace, `cat ${shellQuote(`${base}.stdout`)}; cat ${shellQuote(`${base}.stderr`)} >&2`, shown)
    }
    yield* Effect.logInfo(`${command}: cache miss, ${record ? `'${changed}' changed` : "no previous run"}`)
    Trace.ensureCacheDirectory(root)
    // A new commit that lands while this runs supersedes it only when it changed its inputs, and never on
    // the protected default branch.
    const branch = Supersede.currentBranch(root)
    let prediction = record ?? Trace.readRecord(root, key)
    for (let started = Supersede.headCommit(root); ;) {
      if (!branch || !started) return (yield* traceRun(workspace, command, tracer, root, cwd, key)).result
      const startedOn = started
      let current = startedOn
      const watch = Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep(supersedePoll)
          const head = Supersede.headCommit(root)
          if (!head || head === current) continue
          if (branch.protected) {
            yield* Effect.logInfo(`${command}: ${Supersede.short(head)} landed on ${branch.name}, the protected branch: never cancelled, keeps running for ${Supersede.short(startedOn)}`)
          } else {
            const input = Supersede.changedInput(prediction, Supersede.commitChanges(root, current, head))
            if (input !== undefined) return { head, input }
            yield* Effect.logInfo(`${command}: ${Supersede.short(head)} landed on ${branch.name}, inputs unchanged: keeps running for ${Supersede.short(head)}`)
          }
          current = head
        }
      })
      const raced = yield* Effect.raceFirst(
        traceRun(workspace, command, tracer, root, cwd, key).pipe(Effect.map(done => ({ done }))),
        watch.pipe(Effect.map(superseded => ({ superseded }))))
      if ("superseded" in raced) {
        const { head, input } = raced.superseded
        yield* Effect.logInfo(`${command}: superseded by ${Supersede.short(head)}: '${input}' changed, cancelled and rerunning on ${Supersede.short(head)}`)
        started = head
        continue
      }
      if (current === startedOn) return raced.done.result
      // Commits landed while it ran: check its real reads against everything they changed.
      const input = Supersede.changedInput(raced.done.record, Supersede.commitChanges(root, startedOn, current))
      if (input === undefined) {
        yield* Effect.logInfo(`${command}: passed on ${Supersede.short(startedOn)}, counts for ${Supersede.short(current)}: inputs unchanged`)
        return raced.done.result
      }
      // Its record would describe files it never read.
      Trace.removeRecord(root, key)
      if (branch.protected) {
        yield* Effect.logInfo(`${command}: passed on ${Supersede.short(startedOn)}; ${Supersede.short(current)} changed '${input}', so ${Supersede.short(current)} needs its own run`)
        return raced.done.result
      }
      yield* Effect.logInfo(`${command}: read '${input}', which ${Supersede.short(current)} changed: rerunning on ${Supersede.short(current)}`)
      prediction = raced.done.record
      started = current
    }
  })

/** How often a running traced command checks for a new commit. */
const supersedePoll = Duration.millis(500)

/** One traced run of a command: its result and the record it stored, if any. */
const traceRun = (workspace: Workspace, command: string, tracer: string, root: string, cwd: string, key: string) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    const base = join(Trace.cacheDirectory(root), key)
    const shown = { cache: false, [displayedCommand]: command } as const
    const run = `${base}.run.json`
    const traced = runtime.execute(stepId, workspace, `EFFECT_CI_TRACED=1 ${shellQuote(tracer)} ${shellQuote(run)} sh -c ${shellQuote(command)}`, shown)
    const untraced = runtime.execute(stepId, workspace, command, shown)
    const outcome = yield* traced.pipe(
      Effect.map(result => ({ result, retried: false })),
      Effect.catch(error => {
        const output = error instanceof CommandError ? `${error.output?.stdout}${error.output?.stderr}` : ""
        // The trace started inside another one, and the environment didn't say so: nothing ran yet.
        if (error instanceof CommandError && error.exitCode === 127 && Trace.alreadyTraced.test(output))
          return Effect.logInfo(`${command}: ${Trace.nestedTraceNote}`).pipe(Effect.andThen(untraced), Effect.map(result => ({ result, retried: true })))
        // The command started a cached `vp` task, which Vite+ 1.9 and earlier can't run inside a trace.
        if (Trace.vitePlusNestedSpawn.test(output))
          return Effect.logWarning(`${command}: Vite+ 1.9 and earlier can't cache a task inside a traced command, so running it again uncached`)
            .pipe(Effect.andThen(untraced), Effect.map(result => ({ result, retried: true })))
        return Effect.fail(error)
      }),
    )
    if (outcome.retried) return { result: outcome.result, record: undefined }
    const result = outcome.result
    const trace = JSON.parse(readFileSync(run, "utf8")) as Trace.RawTrace
    const next = Trace.recordRun(root, cwd, command, trace)
    if (next) {
      renameSync(`${run}.stdout`, `${base}.stdout`)
      renameSync(`${run}.stderr`, `${base}.stderr`)
      Trace.writeRecord(root, key, next)
    } else yield* Effect.logInfo(`${command}: not cached${trace.incomplete ? `: ${trace.incomplete}` : ""}`)
    return { result, record: next }
  })

/**
 * In a Vite+ project, runs a package.json script as a cached Vite+ script, so Vite+ expands the
 * `vp run` or `vpr` inside it. Any other command runs as is: Vite+ caches the tasks it starts.
 */
const vitePlusExec = (workspace: Workspace, command: string): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const script = (yield* executionMode) === "execute" ? packageScript(workspace.cwd, command) : undefined
    if (script) return yield* vitePlusRun(workspace, script, true, { command })
    return yield* workspace.exec(command, { cache: false })
  }).pipe(Effect.catchIf(
    (error): error is CommandFailure => error instanceof CommandError || error instanceof CommandCheckpointError || error instanceof CommandExecutionError,
    error => Effect.fail(error),
    error => Effect.die(error)))

export class ToolchainError extends Error {
  readonly _tag = "ToolchainError"
  readonly cwd: string

  constructor(cwd: string, message: string) {
    super(message)
    this.cwd = cwd
  }
}

export interface NodeToolchain {
  readonly version: string
  readonly workspace: Workspace
  readonly install: Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
  readonly exec: (
    command: string,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
}

export interface MiseInstallOptions {
  readonly locked?: boolean
}

export interface MiseToolchain {
  readonly workspace: Workspace
  readonly install: (
    options?: MiseInstallOptions,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
  readonly exec: (
    command: string,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
}

const miseEnvironment = [
  "MISE_DATA_DIR=.effect-ci/cache/mise/data",
  "MISE_CACHE_DIR=.effect-ci/cache/mise/cache",
].join(" ")

const nodeVersion = (packageJson: string | undefined): string | undefined => {
  if (!packageJson) return undefined

  const value = JSON.parse(packageJson) as {
    readonly devEngines?: {
      readonly runtime?: ReadonlyArray<{
        readonly name?: string
        readonly version?: string
      }> | {
        readonly name?: string
        readonly version?: string
      }
    }
  }
  const runtime = Array.isArray(value.devEngines?.runtime)
    ? value.devEngines.runtime[0]
    : value.devEngines?.runtime

  return runtime?.name === "node" ? runtime.version : undefined
}

const node = (
  workspace: Workspace,
): Effect.Effect<NodeToolchain, ToolchainError, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    let version: string | undefined

    for (const path of [".node-version", ".nvmrc"]) {
      const contents = yield* workspace.readFile(path)

      if (contents) {
        version = contents.trim()
        break
      }
    }

    version ??= nodeVersion(yield* workspace.readFile("package.json"))

    if (!version) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        "Could not find a Node.js version in .node-version, .nvmrc, or package.json#devEngines.runtime",
      ))
    }

    if (!/^[a-zA-Z0-9][a-zA-Z0-9._+*/-]*$/.test(version)) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        `Invalid Node.js version request: ${version}`,
      ))
    }

    const tool = shellWord(`node@${version}`)

    return {
      version,
      workspace,
      install: workspace.exec(`${miseEnvironment} mise --yes install ${tool}`, { cache: false }),
      exec: (command: string) => workspace.exec(
        `${miseEnvironment} mise exec ${tool} -- ${command}`,
        { cache: false },
      ),
    }
  }).pipe(
    Effect.mapError((error) => error instanceof ToolchainError
      ? error
      : new ToolchainError(workspace.cwd, String(error))),
  )

const mise = (
  workspace: Workspace,
): Effect.Effect<MiseToolchain, ToolchainError, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const configurations = ["mise.toml", ".mise.toml", ".tool-versions"]
    let configured = false

    for (const path of configurations) {
      if (yield* workspace.exists(path)) {
        configured = true
        break
      }
    }

    if (!configured) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        `Could not find a Mise configuration (${configurations.join(", ")})`,
      ))
    }

    return {
      workspace,
      install: (options?: MiseInstallOptions) => workspace.exec(
        `${miseEnvironment} mise --yes${options?.locked ? " --locked" : ""} install`,
        { cache: false },
      ),
      exec: (command: string) => workspace.exec(
        `${miseEnvironment} mise exec -- ${command}`,
        { cache: false },
      ),
    }
  }).pipe(
    Effect.mapError((error) => error instanceof ToolchainError
      ? error
      : new ToolchainError(workspace.cwd, String(error))),
  )

const turbo = (workspace: Workspace) => Effect.gen(function* () {
  const runtime = yield* Runtime
  const owner = yield* CurrentStep
  const dependencies = [...runtime.edges]
    .filter(edge => edge.startsWith(`${owner}->`))
    .map(edge => edge.slice(owner.length + 2))
  return makeTurboToolchain(workspace, owner, Effect.gen(function* () {
    const current = yield* CurrentStep
    for (const dependency of dependencies) yield* runtime.addDependency(current, dependency)
  }))
})

export const Toolchain = { node, mise, turbo } as const

export interface SourceService {
  /** Acquire the repository and immutable revision selected by the initiating event. */
  readonly checkout: Effect.Effect<Workspace, unknown>
  /** Provider-neutral provenance for logs, evidence, and cache identity. */
  readonly reference?: SourceReference
  /** Optional provider diff (including non-Git sources). Missing knowledge runs work. */
  readonly changes?: (comparison?: SourceComparison) => Effect.Effect<SourceChanges, unknown>
}

/** A destination-scoped read capability, not a cache or permission to publish. */
export interface WorkspaceChangeProvider {
  readonly changed: (request: {
    readonly workflowId: string
    readonly stepId: string
    readonly workspace: Workspace
    readonly patterns: ReadonlyArray<string>
  }) => Effect.Effect<boolean | undefined, unknown>
}

export class Source extends Context.Service<Source, SourceQueries>()(
  "@effect-ci/Source",
) {}

const localSource: SourceService = {
  checkout: Effect.sync(() => Workspace.local(process.cwd())),
  reference: { kind: "local", path: process.cwd() },
}

export interface CommandExecutionRequest {
  readonly command: string
  readonly [literalCmd]?: string
  /** Position in the action, including commands reused by a check-cache layer. */
  readonly commandIndex?: number
  readonly onOutput: (stream: "stdout" | "stderr", text: string) => void
  readonly options: WorkflowStepConfig
  readonly stepId: string
  readonly workflowId: string
  readonly workspace: Workspace
}

export interface CommandExecutionResult {
  readonly exitCode: number
  readonly stderr: string
  readonly stdout: string
}

export interface CommandExecutor {
  /**
   * The executor maps retry and timeout options to its native runtime. When
   * omitted, Effect applies the policy around the complete action body.
   */
  readonly handlesStepOptions?: boolean
  readonly execute: (
    request: CommandExecutionRequest,
  ) => Effect.Effect<CommandExecutionResult, CommandFailure>
}

export interface CheckCacheRequest {
  readonly command: string
  readonly event: WorkflowEventShape
  readonly policy: { readonly scope: CheckReuseScope; readonly agents?: false }
  readonly stepId: string
  /** What the command reports about its reads, when a tool traces them. */
  readonly trace?: CommandTrace
  readonly workflowId: string
  readonly workspace: Workspace
}

/** Runner policy for reusing side-effect-free checks with the same exact inputs. */
export interface CheckCache {
  readonly lookup: (request: CheckCacheRequest) => Effect.Effect<boolean, unknown>
  /** Called only after successful execution. The result is the runner's output,
   * never an action-provided assertion. Older read-only adapters may ignore it. */
  readonly record: (request: CheckCacheRequest, result?: CommandExecutionResult) => Effect.Effect<void, unknown>
}

export interface StepResultCacheRequest {
  readonly event: WorkflowEventShape
  readonly stepId: string
  readonly workflowId: string
}

/** Host-owned reuse of completed computation, including its returned artifacts.
 * Enrollment, input verification and value hydration belong to the adapter.
 * An absent result is a miss; { value: undefined } is a valid stored result.
 * Never enroll external writes, deployments or approval decisions.
 */
export interface StepResultCache {
  readonly lookup: (request: StepResultCacheRequest) => Effect.Effect<{ readonly value: unknown } | undefined, unknown>
  /** Called after successful execution and workspace commit, never before. */
  readonly record: (request: StepResultCacheRequest, value: unknown) => Effect.Effect<void, unknown>
}

// Optional cache availability must not become a business failure or a false hit.
// Suspend the callback too: adapters can throw before returning an Effect.
// Cancellation, unlike an outage, must still stop the caller.
const cacheOrElse = <A>(operation: () => Effect.Effect<A, unknown>, fallback: A) =>
  Effect.suspend(operation).pipe(Effect.catchCause(cause => Cause.hasInterrupts(cause)
    ? Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
    : Effect.succeed(fallback)))

export interface WorkspaceFileSystem {
  readonly exists: (
    workspace: Workspace,
    path: string,
    stepId: string,
  ) => Effect.Effect<boolean, unknown>
  readonly readFile: (
    workspace: Workspace,
    path: string,
    stepId: string,
  ) => Effect.Effect<string | undefined, unknown>
}

const localWorkspaceFileSystem: WorkspaceFileSystem = {
  exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
  readFile: (workspace, path) => Effect.try({
    try: () => {
      const target = join(workspace.cwd, path)

      return existsSync(target) ? readFileSync(target, "utf8") : undefined
    },
    catch: WorkflowOperationError.from,
  }),
}

export interface WorkspacePersistence {
  readonly commit: (request: {
    readonly stepId: string
    readonly workflowId: string
    readonly workspace: Workspace
  }) => Effect.Effect<Workspace, unknown>
  readonly checkpoint: (request: {
    readonly name: string
    readonly stepId: string
    readonly workflowId: string
    readonly workspace: Workspace
  }) => Effect.Effect<WorkspaceCheckpointHandle, unknown>
  readonly restore: (request: {
    readonly checkpoint: WorkspaceCheckpoint
    readonly stepId: string
    readonly workflowId: string
  }) => Effect.Effect<Workspace, unknown>
}

export interface Workflow<A> {
  readonly id: string
  readonly effect: Effect.Effect<A, unknown, Runtime | CurrentStep | WorkflowEvent | Approval>
}

/** Runner-owned reusable workspace cache policy. */
export interface WorkspaceCachePolicy {
  readonly key: string
  readonly keyFiles: ReadonlyArray<string>
  readonly paths: ReadonlyArray<string>
}

export type WorkflowEventName =
  | "deploy_hook"
  | "deployment"
  | "deployment_status"
  | "merge_group"
  | "observability_issue"
  | "pull_request"
  | "push"
  | "release"
  | "workflow_dispatch"

export type SourceReference =
  | {
      readonly kind: "artifact"
      readonly digest: string
      readonly name: string
    }
  | {
      readonly kind: "durable_object"
      readonly id: string
      readonly revision: string
    }
  | {
      readonly kind: "git"
      readonly repository: string
      readonly revision: string
    }
  | {
      readonly kind: "local"
      readonly path: string
      readonly revision?: string
    }
  | {
      readonly kind: "r2"
      readonly bucket: string
      readonly digest: string
      readonly key: string
    }

export interface WorkflowEventShape {
  readonly type: WorkflowEventName
  readonly payload?: unknown
  /** Event adapter's affected-files comparison, not a cache/attestation identity. */
  readonly comparison?: SourceComparison
  /** Source selected by the event adapter. Non-source events may omit it. */
  readonly source?: SourceReference
  /** A normalized source ref such as `refs/heads/main` or `refs/tags/v1.0.0`. */
  readonly ref?: string
  /** The immutable source revision, normally a commit SHA. */
  readonly revision?: string
}

export class WorkflowEvent extends Context.Service<WorkflowEvent, WorkflowEventShape>()(
  "@effect-ci/WorkflowEvent",
) {}

/** A serializable predicate that can be rendered in a plan before it runs. */
export type Condition =
  | { readonly _tag: "event"; readonly oneOf: ReadonlyArray<WorkflowEventName> }
  | { readonly _tag: "ref"; readonly oneOf: ReadonlyArray<string> }
  | { readonly _tag: "all"; readonly conditions: ReadonlyArray<Condition> }
  | { readonly _tag: "any"; readonly conditions: ReadonlyArray<Condition> }
  | { readonly _tag: "not"; readonly condition: Condition }

export const Condition = {
  event: (...oneOf: ReadonlyArray<WorkflowEventName>): Condition => ({
    _tag: "event",
    oneOf,
  }),
  ref: (...oneOf: ReadonlyArray<string>): Condition => ({
    _tag: "ref",
    oneOf,
  }),
  all: (...conditions: ReadonlyArray<Condition>): Condition => ({
    _tag: "all",
    conditions,
  }),
  any: (...conditions: ReadonlyArray<Condition>): Condition => ({
    _tag: "any",
    conditions,
  }),
  not: (condition: Condition): Condition => ({ _tag: "not", condition }),
} as const

const actionDefinitions = new WeakMap<object, StepDefinition>()

const registerDefinition = (runtime: RuntimeShape, definition: StepDefinition): void => {
  const existing = runtime.definitions.get(definition.id)
  if (existing && existing !== definition &&
      (!definition.identity || existing.identity !== definition.identity)) {
    throw new Error(`Duplicate CI action id: ${definition.id}`)
  }
  if (!existing) runtime.definitions.set(definition.id, definition)
}

const bodyToEffect = <A>(body: StepBody<A>): Effect.Effect<A, unknown, any> => {
  if (Effect.isEffect(body)) return body as Effect.Effect<A, unknown, any>

  return Effect.suspend(() => {
    const result = body()

    if (Effect.isEffect(result)) return result

    if (result && typeof result === "object" && "next" in result) {
      return Effect.gen(() => result as Generator<any, A, any>)
    }

    if (result && typeof result === "object" && "then" in result) {
      return Effect.tryPromise({
        try: () => result as Promise<A>,
        catch: (error) => isTaggedError(error) ? error : WorkflowOperationError.from(error),
      })
    }

    return Effect.succeed(result as A)
  })
}

const validateStepOptions = (id: string, options: StepOptions): void => {
  if (options.retries) {
    if (!Number.isInteger(options.retries.limit) || options.retries.limit < 0) {
      throw new Error(`CI step ${id} retry limit must be a non-negative integer`)
    }
    if (typeof options.retries.delay === "number" && options.retries.delay < 0) {
      throw new Error(`CI step ${id} retry delay cannot be negative`)
    }
  }
  if (typeof options.timeout === "number" && options.timeout <= 0) {
    throw new Error(`CI step ${id} timeout must be greater than zero`)
  }
}

const runStep = <A>(
  definition: StepDefinition,
  dependencies: ReadonlyArray<string> = [],
): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  const id = definition.id
  const effect = Effect.gen(function* () {
    const boundary = yield* Effect.serviceOption(PolicyBody)
    if (boundary._tag === "Some" && boundary.value) {
      return yield* Effect.fail(new WorkflowPlanError(
        `Resolve dependency ${id} during action construction, before returning the policy-bearing body`,
      ))
    }
    const runtime = yield* Runtime
    registerDefinition(runtime, definition)
    const parent = yield* CurrentStep
    yield* runtime.demand(parent, id)
    for (const dependency of dependencies) {
      yield* runtime.addDependency(id, dependency)
    }
    return (yield* Cache.get(runtime.cache, id)) as A
  })
  actionIds.set(effect as object, id)
  actionDefinitions.set(effect as object, definition)
  return effect
}

const actionIds = new WeakMap<object, string>()
const actionFactoryIds = new WeakMap<Function, string>()

export const optional = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R | Runtime> => {
  const stepId = actionIds.get(effect as object)
  if (!stepId) throw new Error("CI.optional expects a CI action or step")

  const optionalEffect = Effect.gen(function* () {
    const runtime = yield* Runtime
    yield* runtime.markOptional(stepId)
    return yield* effect.pipe(
      Effect.catch((error) => runtime.recoverOptional(stepId).pipe(
        Effect.flatMap((recovered) => recovered
          ? Effect.undefined
          : Effect.fail(error)),
      )),
    )
  })
  actionIds.set(optionalEffect as object, stepId)
  const definition = actionDefinitions.get(effect as object)
  if (definition) actionDefinitions.set(optionalEffect as object, definition)
  return optionalEffect
}

/**
 * Conditionally executes an action while preserving the predicate in the plan.
 * Use ordinary Effect control flow for runtime-only decisions; use `when` when
 * operators and remote runners need to inspect the branch before execution.
 */
export const when = <A, E, R>(
  condition: Condition,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R | Runtime | CurrentStep | WorkflowEvent> => {
  const stepId = actionIds.get(effect as object)
  if (!stepId) throw new Error("CI.when expects a CI action or step")

  const conditional = Effect.gen(function* () {
    const runtime = yield* Runtime
    const definition = actionDefinitions.get(effect as object)
    if (definition) registerDefinition(runtime, definition)
    const parent = yield* CurrentStep

    if (runtime.mode === "plan") {
      const value = yield* effect
      const node = runtime.nodes.get(stepId)
      if (node) node.condition = condition
      return value
    }

    const event = yield* WorkflowEvent
    if (matchesCondition(condition, event)) return yield* effect

    yield* runtime.demand(parent, stepId)
    yield* runtime.skip(stepId, condition)
    return undefined
  })

  actionIds.set(conditional as object, stepId)
  const definition = actionDefinitions.get(effect as object)
  if (definition) actionDefinitions.set(conditional as object, definition)
  return conditional
}

/**
 * `Effect.all`, so workflows need not import `effect`. With `concurrency` the
 * actions run in parallel: siblings in the plan. Without it they run in order.
 * Whatever the workflow yields next runs after all of them.
 */
export const all: typeof Effect.all = Effect.all

/** A failure shared by several branches (a memoized prerequisite) is one failure. */
const failedTogether = <E>(errors: ReadonlyArray<E>): E | AggregateError => {
  const distinct = [...new Set(errors)]
  return distinct.length === 1 ? distinct[0]! : new AggregateError(
    distinct, `${distinct.length} actions failed. Inspect the failed action checkpoints.`,
  )
}

export const step = <A>(
  id: string,
  body: StepBody<A>,
  options: StepOptions = {},
): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  validateStepOptions(id, options)
  return runStep({ id, body: bodyToEffect(body), options })
}

export const action = <
  A = Workspace,
  Args extends ReadonlyArray<unknown> = ReadonlyArray<never>,
>(
  id: string,
  construction: ActionConstruction<Args, NoInfer<A>>,
  options: ActionOptions = {},
): ((...args: Args) => Effect.Effect<A, unknown, Runtime | CurrentStep>) => {
  const identity = {}

  const factory = (...args: Args): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
    validateStepOptions(id, options)
    const rollback = options.rollback
      ? (() => {
          const rollbackEffect = options.rollback!()
          const rollbackId = actionFactoryIds.get(options.rollback!)
          if (!rollbackId) {
            throw new Error(`Rollback for ${id} must be a CI action`)
          }
          return { id: rollbackId, effect: rollbackEffect }
        })()
      : undefined
    const { rollback: _rollback, ...stepOptions } = options
    const definition: StepDefinition = {
      identity,
      id,
      body: bodyToEffect(construction).pipe(
        Effect.flatMap((handler) => bodyToEffect(() => handler(...args))),
      ),
      prepare: bodyToEffect(construction).pipe(
        Effect.map((handler) => bodyToEffect(() => handler(...args))),
      ),
      options: stepOptions,
      ...(rollback ? { rollback } : {}),
    }
    return runStep(definition)
  }

  actionFactories.add(factory)
  actionFactoryIds.set(factory, id)
  return factory
}

/**
 * A side-effect-free assertion whose success can be reused by a trusted runner.
 * Checks return no workspace revision or domain output: they either succeed or fail.
 * A handler may end with `workspace.exec(...)`; its workspace is discarded, so a
 * runner never commits (snapshots) a check's workspace after the command passes.
 */
export const check = <Args extends ReadonlyArray<unknown> = ReadonlyArray<never>>(
  id: string,
  construction: ActionConstruction<Args, void>,
  options: CheckOptions = {},
): ((...args: Args) => Effect.Effect<void, unknown, Runtime | CurrentStep>) =>
  action<void, Args>(id, bodyToEffect(construction).pipe(Effect.map((handler) =>
    (...args: Args) => Effect.asVoid(bodyToEffect(() => handler(...args))))), options as ActionOptions)

export const workflow = <A>(
  id: string,
  body: WorkflowBody<A>,
): Workflow<A> => ({
  id,
  effect: bodyToEffect(body),
})

const makeLocalCommandExecutor = (output: "inherit" | "silent" = "inherit"): CommandExecutor => ({
  execute: ({ command, [literalCmd]: cmd, onOutput, stepId, workspace }) => Effect.callback<CommandExecutionResult, CommandError>((resume) => {
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    // This descriptor belongs to the current runtime/reporter process pair.
    // Business commands have only stdin/stdout/stderr, not that event pipe.
    // Nested SDK/CLI processes must not write into a stale descriptor or
    // impersonate this workflow's events. The parent's emitter stays required.
    // Variables CI.secret marked stay with this process; commands never inherit them.
    const { EFFECT_CI_EVENT_FD: _eventPipe, ...inherited } = process.env
    const commandEnvironment = Object.fromEntries(Object.entries(inherited).filter(([name]) => !markedSecrets.names.has(name))) as NodeJS.ProcessEnv
    const colorDepth = output === "inherit"
      && process.env.FORCE_COLOR === undefined
      && process.env.NO_COLOR === undefined
      && process.env.NODE_DISABLE_COLORS === undefined
      ? Math.max(
          process.stdout.isTTY ? process.stdout.getColorDepth() : 1,
          process.stderr.isTTY ? process.stderr.getColorDepth() : 1,
        )
      : 1
    const spawnOptions = {
      cwd: workspace.cwd,
      env: colorDepth > 1
        ? { ...commandEnvironment, FORCE_COLOR: colorDepth >= 24 ? "3" : colorDepth >= 8 ? "2" : "1" }
        : commandEnvironment,
      stdio: ["inherit", "pipe", "pipe"] as ["inherit", "pipe", "pipe"],
    }
    const child = cmd
      ? spawn(cmd, ["/d", "/s", "/v:off", "/c", `"${command}"`], { ...spawnOptions, windowsVerbatimArguments: true })
      : spawn(command, { ...spawnOptions, shell: true })

    const forward = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = scrubSecrets(chunk.toString())
      if (stream === "stdout") {
        stdout.push(text)
      } else {
        stderr.push(text)
      }
      onOutput(stream, text)
    }

    child.stdout?.on("data", (chunk: Buffer) => forward("stdout", chunk))
    child.stderr?.on("data", (chunk: Buffer) => forward("stderr", chunk))

    child.once("error", () => resume(Effect.fail(new CommandError(stepId, command, workspace.cwd, 1))))
    child.once("close", (code) => {
      const stdoutText = scrubSecrets(stdout.join("")), stderrText = scrubSecrets(stderr.join(""))
      // Agent failures need diagnostics from this attempt, not a second execution.
      // Keep only the tail of each stream in the error envelope (32K characters).
      const limit = 32 * 1024
      resume(code === 0
        ? Effect.succeed({ exitCode: 0, stderr: stderrText, stdout: stdoutText })
        : Effect.fail(new CommandError(stepId, command, workspace.cwd, code ?? 1, undefined, {
            stdout: stdoutText.slice(-limit), stderr: stderrText.slice(-limit),
            truncated: stdoutText.length > limit || stderrText.length > limit,
          })))
    })

    // Interrupted (a cancelled or superseded check): stop the command and everything it started.
    return Effect.sync(() => killTree(child.pid))
  }),
})

/** SIGTERM to a process and its descendants, children first, so none outlives a cancelled command. */
const killTree = (pid: number | undefined) => {
  if (pid === undefined) return
  const children = new Map<number, Array<number>>()
  try {
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number)
      if (child && parent) children.set(parent, [...children.get(parent) ?? [], child])
    }
  } catch { /* no ps: only the command itself */ }
  const order: Array<number> = []
  const visit = (id: number) => { for (const child of children.get(id) ?? []) visit(child); order.push(id) }
  visit(pid)
  for (const id of order) try { process.kill(id, "SIGTERM") } catch { /* already gone */ }
}

const withStepPolicy = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: WorkflowStepConfig,
): Effect.Effect<A, any, R> => {
  let attempt = 0
  const effectBody = effect
  effect = Effect.suspend(() => effectBody.pipe(Effect.provideService(Attempt, ++attempt))) as Effect.Effect<A, E, R>
  const timed = options.timeout === undefined
    ? effect
    : effect.pipe(Effect.timeout(options.timeout))
  const retries = options.retries

  if (!retries || retries.limit <= 0) return timed

  const schedule: Schedule.Schedule<any, any> = retries.backoff === "exponential"
    ? Schedule.exponential(retries.delay)
    : retries.backoff === "linear"
    ? Schedule.addDelay(
        Schedule.forever,
        ({ output: attempt }) => Effect.succeed(Duration.times(
          Duration.fromInputUnsafe(retries.delay),
          attempt + 1,
        )),
      )
    : Schedule.spaced(retries.delay)

  return timed.pipe(Effect.retry({ times: retries.limit, schedule }))
}

const makeRuntime = (
  workflowId: string,
  ci: boolean,
  mode: WorkflowPlan["mode"],
  output: "inherit" | "silent",
  emitEvent: (event: RuntimeEvent) => Effect.Effect<void>,
  event: WorkflowEventShape,
  approvalHandler?: ApprovalHandler,
  commandExecutor: CommandExecutor = makeLocalCommandExecutor(output),
  workspaceFileSystem: WorkspaceFileSystem = localWorkspaceFileSystem,
  workspacePersistence: WorkspacePersistence = {
    commit: ({ workspace }) => Effect.succeed(workspace),
    checkpoint: () => Effect.succeed({ provider: "local", value: undefined }),
    restore: ({ checkpoint }) => Effect.succeed(checkpoint.workspace),
  },
  checkCache?: CheckCache,
  rerun?: {
    readonly previous: WorkflowAttempt
    readonly selection: WorkflowRerunPlan
  },
  actionExecutor?: ActionExecutor,
  stepResultCache?: StepResultCache,
  workspaceChanges?: WorkspaceChangeProvider,
  force = false,
) =>
  Effect.gen(function* () {
    const definitions = new Map<string, StepDefinition>()
    const bufferedEvents = new Map<string, Array<RuntimeEvent>>()
    const emitOutsideBody = emitEvent
    emitEvent = (event) => {
      const buffer = "stepId" in event ? bufferedEvents.get(event.stepId) : undefined
      return buffer ? Effect.sync(() => { buffer.push(event) }) : emitOutsideBody(event)
    }
    const nodes = new Map<string, RuntimeNode>()
    const afterEdges = new Set<string>()
    const edges = new Set<string>()
    const failureOrigins = new Map<unknown, string>()
    const optionalSteps = new Set<string>()
    const outputs = new Map<string, unknown>()
    const order = makeDemandOrder()
    const completedRollbacks: Array<{
      readonly primaryId: string
      readonly rollbackId: string
      readonly effect: Effect.Effect<unknown, unknown, any>
    }> = []
    const reusable = new Set(rerun?.selection.reuse ?? [])
    const previousNodes = new Map(
      rerun?.previous.plan.nodes.map((node) => [node.id, node]) ?? [],
    )
    let runtime!: RuntimeShape

    for (const id of reusable) {
      const previousNode = previousNodes.get(id)
      if (!previousNode) {
        return yield* Effect.fail(new WorkflowPlanError(
          `Previous attempt has no plan node for reusable step: ${id}`,
        ))
      }
      if (!Object.hasOwn(rerun?.previous.outputs ?? {}, id)) {
        return yield* Effect.fail(new WorkflowPlanError(
          `Previous attempt has no output for reusable step: ${id}`,
        ))
      }

      for (const dependency of previousNode.dependencies) edges.add(`${id}->${dependency}`)
      for (const dependency of previousNode.after) afterEdges.add(`${id}->${dependency}`)
      if (previousNode.optional) optionalSteps.add(id)
      nodes.set(id, {
        id,
        artifacts: [...(previousNode.artifacts ?? [])],
        commands: [...previousNode.commands],
        ...(previousNode.approval ? { approval: previousNode.approval } : {}),
        ...(previousNode.condition ? { condition: previousNode.condition } : {}),
        ...(previousNode.rollbackFor
          ? { rollbackFor: previousNode.rollbackFor }
          : {}),
        secrets: new Set(previousNode.secrets ?? []),
        executedCommands: 0,
        verifiedCommands: 0,
        status: "reused",
      })
      outputs.set(id, rerun!.previous.outputs[id])
      yield* emitEvent({
        type: "step.status",
        workflowId,
        stepId: id,
        status: "reused",
        optional: previousNode.optional,
        timestamp: new Date().toISOString(),
      })
    }

    const cache = yield* Cache.make<string, unknown, unknown, Runtime, "lookup">({
      capacity: 1_000,
      timeToLive: Duration.infinity,
      requireServicesAt: "lookup",
      lookup: (id) => {
        const definition = definitions.get(id)
        if (!definition) return Effect.fail(new WorkflowOperationError(`Unknown CI step: ${id}`))

        const node: RuntimeNode = nodes.get(id) ?? {
          id,
          artifacts: [],
          commands: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          status: "planned" as const,
        }
        nodes.set(id, node)

        if (reusable.has(id)) {
          const reused = Effect.succeed(outputs.get(id))
          if (!definition.rollback || mode !== "execute") return reused

          return runtime.registerRollback(
            id,
            definition.rollback.id,
            definition.rollback.effect,
          ).pipe(
            Effect.tap(() => Effect.sync(() => {
              completedRollbacks.push({
                primaryId: id,
                rollbackId: definition.rollback!.id,
                effect: definition.rollback!.effect,
              })
            })),
            Effect.andThen(reused),
          )
        }

        node.status = mode === "plan" ? "planned" : "queued"
        const queued = emitEvent({
          type: "step.status",
          workflowId,
          stepId: id,
          status: node.status,
          optional: optionalSteps.has(id),
          timestamp: new Date().toISOString(),
        })

        const prepared = definition.prepare ?? Effect.succeed(definition.body)
        const commit = (value: unknown) => mode === "execute" && value instanceof Workspace
          ? workspacePersistence.commit({ stepId: id, workflowId, workspace: value })
          : Effect.succeed(value)
        const body = prepared.pipe(Effect.flatMap((leaf) => {
          if (mode === "execute" && actionExecutor && definition.options.checkpoint !== "command" &&
            (definition.options.retries !== undefined || definition.options.timeout !== undefined)) {
            node.status = "running"
            const started = emitEvent({ type: "step.status", workflowId, stepId: id,
              status: "running", optional: optionalSteps.has(id), timestamp: new Date().toISOString() })
            return started.pipe(Effect.andThen(actionExecutor.execute({
              stepId: id,
              options: definition.options,
              run: (attempt) => Effect.sync(() => {
                node.commands.length = 0
                bufferedEvents.set(id, [])
              }).pipe(
                Effect.andThen(leaf),
                Effect.flatMap(commit),
                Effect.map((value) => ({ value, commands: [...node.commands], events: [...bufferedEvents.get(id)!],
                  metadata: { artifacts: [...node.artifacts], secrets: [...node.secrets],
                    ...(node.approval ? { approval: node.approval } : {}) } })),
                Effect.provideService(Attempt, attempt),
                Effect.provideService(PolicyBody, true),
              ),
            })), Effect.tap((result) => {
              bufferedEvents.delete(id)
              return Effect.forEach(result.events ?? [], emitOutsideBody, { discard: true })
            }), Effect.ensuring(Effect.sync(() => { bufferedEvents.delete(id) })), Effect.map((result) => {
              node.commands.splice(0, node.commands.length, ...result.commands)
              if (result.metadata) {
                node.artifacts.splice(0, node.artifacts.length, ...result.metadata.artifacts)
                node.secrets.clear()
                for (const secret of result.metadata.secrets) node.secrets.add(secret)
                if (result.metadata.approval) node.approval = result.metadata.approval
              }
              return result.value
            }))
          }
          return (commandExecutor.handlesStepOptions ? leaf : withStepPolicy(leaf, definition.options))
            .pipe(Effect.flatMap(commit))
        }))

        const resultRequest = { workflowId, stepId: id, event }
        let resultReused = false
        // Resolve before construction: a returned workspace contains the output
        // of its prerequisites, so a hit need not recreate those dependencies.
        // Rollback-bearing actions always execute their normal lifecycle.
        // A forced run still records, so the next run can reuse its fresh result.
        const reusableBody = mode === "execute" && stepResultCache && !definition.rollback
          ? (force ? Effect.undefined : cacheOrElse(() => stepResultCache.lookup(resultRequest), undefined)).pipe(
              Effect.flatMap((stored) => {
                if (stored !== undefined) {
                  resultReused = true
                  return Effect.succeed(stored.value)
                }
                return body.pipe(Effect.tap((value) =>
                  cacheOrElse(() => stepResultCache.record(resultRequest, value), undefined)))
              }),
            )
          : body

        return order.sequence(queued.pipe(Effect.andThen(reusableBody))).pipe(
          Effect.provideService(CurrentStep, id),
          Effect.annotateLogs({ "ci.step": id, "ci.attempt": 1 }),
          Effect.tap((value) => Effect.sync(() => {
            outputs.set(id, value)
          })),
          Effect.tap(() => {
            if (!definition.rollback) return Effect.void

            if (mode === "plan") {
              return runtime.registerRollback(
                id,
                definition.rollback.id,
                definition.rollback.effect,
              )
            }

            return runtime.registerRollback(
              id,
              definition.rollback.id,
              definition.rollback.effect,
            ).pipe(Effect.tap(() => Effect.sync(() => {
              completedRollbacks.push({
                primaryId: id,
                rollbackId: definition.rollback!.id,
                effect: definition.rollback!.effect,
              })
            })))
          }),
          Effect.tap(() => {
            node.status = mode === "plan"
              ? "planned"
              : resultReused
              ? "reused"
              : node.verifiedCommands > 0 && node.executedCommands === 0
              ? "verified"
              : "complete"

            return emitEvent({
              type: "step.status",
              workflowId,
              stepId: id,
              status: node.status,
              optional: optionalSteps.has(id),
              timestamp: new Date().toISOString(),
            })
          }),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            const cause = exit.cause
            const interrupted = !Cause.hasFails(cause) && !Cause.hasDies(cause)
            const error = Cause.squash(cause)
            const origin = failureOrigins.get(error)
            node.status = interrupted || (origin && origin !== id) ? "skipped" : "failed"
            if (!interrupted && !origin) failureOrigins.set(error, id)

            const status = emitEvent({
              type: "step.status",
              workflowId,
              stepId: id,
              status: node.status,
              optional: optionalSteps.has(id),
              timestamp: new Date().toISOString(),
            })
            // A native action checkpoint can restore a CommandError without
            // rerunning its body. Emit only the failing command's typed data,
            // once at its origin, before status observers render the failure.
            if (error instanceof CommandError && error.stepId === id && error.output && node.status === "failed") {
              const output = boundedCommandOutput(error.output.stdout, error.output.stderr)
              return emitEvent({ type: "step.command.failed", workflowId, stepId: id,
                diagnostics: { version: 1, stepId: id, command: error.command, cwd: error.cwd,
                  exitCode: error.exitCode, output: { ...output, truncated: output.truncated || error.output.truncated } },
                timestamp: new Date().toISOString(),
              }).pipe(Effect.andThen(status))
            }
            if ((error instanceof CommandExecutionError || error instanceof CommandCheckpointError) &&
                error.stepId === id && node.status === "failed") {
              return emitEvent({ type: "step.command.unavailable", workflowId, stepId: id,
                stage: error.stage, timestamp: new Date().toISOString(),
              }).pipe(Effect.andThen(status))
            }
            return status
          }),
        )
      },
    })

    runtime = {
      definitions,
      ci,
      workflowId,
      mode,
      force,
      nodes,
      afterEdges,
      edges,
      optionalSteps,
      outputs,
      cache,
      addDependency: (parent, child) => Effect.gen(function* () {
        if (parent === "$workflow") return
        edges.add(`${parent}->${child}`)
        yield* emitEvent({
          type: "dependency.added",
          workflowId,
          stepId: parent,
          dependency: child,
          timestamp: new Date().toISOString(),
        })
      }),
      demand: (parent, child) => order.demand(child).pipe(
        Effect.tap((before) => Effect.sync(() => {
          for (const id of before) afterEdges.add(`${child}->${id}`)
        })),
        Effect.andThen(runtime.addDependency(parent, child)),
      ),
      root: order.root,
      markOptional: (stepId) => Effect.sync(() => {
        optionalSteps.add(stepId)
      }),
      skip: (stepId, condition) => Effect.gen(function* () {
        const definition = definitions.get(stepId)
        if (!definition) {
          return yield* Effect.die(new Error(`Unknown CI step: ${stepId}`))
        }
        const node = nodes.get(stepId) ?? {
          id: stepId,
          artifacts: [],
          commands: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          status: "skipped" as const,
        }
        node.condition = condition
        node.status = "skipped"
        nodes.set(stepId, node)
        yield* emitEvent({
          type: "step.status",
          workflowId,
          stepId,
          status: "skipped",
          optional: optionalSteps.has(stepId),
          timestamp: new Date().toISOString(),
        })
      }),
      registerRollback: (primaryId, rollbackId, rollback) => Effect.gen(function* () {
        const node = nodes.get(rollbackId) ?? {
          id: rollbackId,
          artifacts: [],
          commands: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          status: mode === "plan" ? "planned" as const : "skipped" as const,
        }
        node.rollbackFor = primaryId
        nodes.set(rollbackId, node)

        if (mode !== "plan") return

        // A rollback is planned in a sequence of its own, not after the primary's prerequisites.
        yield* order.sequence(rollback).pipe(
          Effect.provideService(CurrentStep, "$rollback"),
          Effect.asVoid,
        )
        const planned = nodes.get(rollbackId)
        if (planned) planned.rollbackFor = primaryId
      }),
      unwind: (original) => Effect.gen(function* () {
        if (mode !== "execute") return

        const failedId = failureOrigins.get(original)
        const failedRollback = failedId
          ? definitions.get(failedId)?.rollback
          : undefined
        const rollbacks = [
          ...(failedId && failedRollback
            ? [{
                primaryId: failedId,
                rollbackId: failedRollback.id,
                effect: failedRollback.effect,
              }]
            : []),
          ...[...completedRollbacks].reverse().filter(
            ({ primaryId }) => primaryId !== failedId,
          ),
        ]
        const failures: Array<unknown> = []

        for (const rollback of rollbacks) {
          yield* runtime.registerRollback(
            rollback.primaryId,
            rollback.rollbackId,
            rollback.effect,
          ).pipe(Effect.orDie)
          yield* order.sequence(rollback.effect).pipe(
            Effect.provideService(CurrentStep, "$rollback"),
            Effect.asVoid,
            Effect.catchCauseIf(cause => Cause.hasFails(cause) || Cause.hasDies(cause),
              cause => Effect.sync(() => { failures.push(Cause.squash(cause)) })),
          )
        }

        if (failures.length > 0) {
          return yield* Effect.fail(new RollbackError(
            failedId ?? "workflow",
            original,
            failures.length === 1 ? failures[0] : new AggregateError(failures),
          ))
        }
      }) as Effect.Effect<undefined, RollbackError>,
      requireSecret: (stepId, name) => Effect.sync(() => {
        const node = nodes.get(stepId)
        if (!node) throw new Error(`Missing plan node for ${stepId}`)
        node.secrets.add(name)
      }),
      recordArtifact: (stepId, artifact) => Effect.sync(() => {
        const node = nodes.get(stepId)
        if (!node) throw new Error(`Missing plan node for ${stepId}`)
        node.artifacts.push(artifact)
      }),
      recoverOptional: (stepId) => Effect.gen(function* () {
        const node = nodes.get(stepId)
        if (!node || node.status !== "failed") return false
        node.status = "warning"
        yield* emitEvent({
          type: "step.status",
          workflowId,
          stepId,
          status: node.status,
          optional: true,
          timestamp: new Date().toISOString(),
        })
        return true
      }),
      execute: (stepId, workspace, command, execOptions) => {
        const node = nodes.get(stepId)
        if (!node) return Effect.die(new Error(`Missing plan node for ${stepId}`))

        node.commands.push({ command: execOptions?.[displayedCommand] ?? command, cwd: workspace.cwd })
        const commandIndex = node.commands.length

        if (mode === "plan") {
          return Effect.succeed(workspace)
        }

        const started = node.status !== "running"
          ? (() => {
            node.status = "running"

            return emitEvent({
              type: "step.status",
              workflowId,
              stepId,
              status: "running",
              optional: optionalSteps.has(stepId),
              timestamp: new Date().toISOString(),
            })
          })()
          : Effect.void

        const reuse = definitions.get(stepId)?.options.reuse
        const policy = reuse && { scope: reuse === true ? "inputs" as const : reuse.scope ?? "inputs",
          ...(reuse !== true && reuse.agents === false ? { agents: false as const } : {}) }
        const checkCacheRequest = policy && !execOptions?.diagnostic
          ? { command, event, policy, stepId, workflowId, workspace,
            ...(execOptions?.trace ? { trace: execOptions.trace } : {}) }
          : undefined
        const verified = checkCache && checkCacheRequest && !force
          ? cacheOrElse(() => checkCache.lookup(checkCacheRequest), false)
          : Effect.succeed(false)

        return started.pipe(
          Effect.andThen(verified),
          Effect.flatMap((isVerified) => {
            if (isVerified) {
              node.verifiedCommands++
              return Effect.succeed(workspace)
            }

            if (!execOptions?.diagnostic) node.executedCommands++
            const definitionOptions = definitions.get(stepId)?.options
            return commandExecutor.execute({
              command,
              ...(execOptions?.[literalCmd] ? { [literalCmd]: execOptions[literalCmd] } : {}),
              commandIndex,
              onOutput: (stream, text) => {
                if (output !== "inherit") return
                if (stream === "stdout") process.stdout.write(text)
                else process.stderr.write(text)
              },
              options: {
                ...(definitionOptions?.retries
                  ? { retries: definitionOptions.retries }
                  : {}),
                ...(definitionOptions?.timeout === undefined
                  ? {}
                  : { timeout: definitionOptions.timeout }),
              },
              stepId,
              workflowId,
              workspace,
            }).pipe(
              // Adapters normally throw CommandError themselves (native runners
              // must fail before checkpointing). Never trust a returned nonzero
              // result as success or record reusable evidence for it.
              Effect.filterOrFail(result => result.exitCode === 0,
                result => new CommandError(stepId, command, workspace.cwd, result.exitCode,
                  undefined, boundedCommandOutput(result.stdout, result.stderr))),
              Effect.tap((result) => checkCache && checkCacheRequest
                ? cacheOrElse(() => checkCache.record(checkCacheRequest, result), undefined)
                : Effect.void),
              Effect.flatMap((result) => Effect.gen(function* () {
                if (result.stdout) {
                  yield* emitEvent({
                    type: "step.output",
                    workflowId,
                    stepId,
                    stream: "stdout",
                    text: result.stdout,
                    timestamp: new Date().toISOString(),
                  })
                }
                if (result.stderr) {
                  yield* emitEvent({
                    type: "step.output",
                    workflowId,
                    stepId,
                    stream: "stderr",
                    text: result.stderr,
                    timestamp: new Date().toISOString(),
                  })
                }

                return workspace
              })),
            )
          }),
        )
      },
      changed: (stepId, workspace, input) => Effect.suspend(() => {
        const patterns = pathPatterns(input)
        if (mode === "plan" || !workspaceChanges) return Effect.succeed(true)
        return cacheOrElse(() => workspaceChanges.changed({ workflowId, stepId, workspace, patterns })
          .pipe(Effect.timeout("30 seconds")), undefined).pipe(Effect.map(value => value !== false))
      }),
      readFile: (stepId, workspace, path) => workspaceFileSystem.readFile(workspace, path, stepId),
      exists: (stepId, workspace, path) => workspaceFileSystem.exists(workspace, path, stepId),
      checkpoint: (stepId, workspace, name) => {
        if (mode === "plan") {
          return Effect.succeed(new WorkspaceCheckpoint(
            name,
            workspace,
            { provider: "plan", value: undefined },
          ))
        }

        return workspacePersistence.checkpoint({
          name,
          stepId,
          workflowId,
          workspace,
        }).pipe(
          Effect.map((handle) => new WorkspaceCheckpoint(
            name,
            workspace.withRevision(handle),
            handle,
          )),
        )
      },
      restore: (stepId, checkpoint) => mode === "plan"
        ? Effect.succeed(checkpoint.workspace)
        : workspacePersistence.restore({ checkpoint, stepId, workflowId }),
      requestApproval: (stepId, request) => {
        const node = nodes.get(stepId)
        if (!node) return Effect.die(new Error(`Missing plan node for ${stepId}`))

        node.approval = request

        if (mode === "plan") {
          return Effect.succeed({ decision: "approved" as const })
        }

        if (!approvalHandler) {
          return Effect.fail(new ApprovalError(
            stepId,
            "unavailable",
            `No approval handler is available for ${stepId}`,
          ))
        }

        const requestId = request.id ? `${workflowId}:${stepId}:${request.id}` : `${workflowId}:${stepId}`
        const requested = emitEvent({
          type: "approval.requested",
          workflowId,
          stepId,
          requestId,
          approval: request,
          timestamp: new Date().toISOString(),
        })

        return requested.pipe(
          Effect.andThen(approvalHandler.request({
            ...request,
            requestId,
            stepId,
            workflowId,
          })),
          Effect.mapError((error) => error instanceof ApprovalError
            ? error
            : new ApprovalError(stepId, "unavailable", String(error))),
          Effect.flatMap((result) => {
            const resolved = emitEvent({
              type: "approval.resolved",
              workflowId,
              stepId,
              requestId,
              decision: result.decision,
              ...(result.actor ? { actor: result.actor } : {}),
              timestamp: new Date().toISOString(),
            })

            return resolved.pipe(
              Effect.andThen(result.decision === "approved"
                ? Effect.succeed(result)
                : Effect.fail(new ApprovalError(
                  stepId,
                  "rejected",
                  `${stepId} was rejected${result.actor ? ` by ${result.actor}` : ""}`,
                ))),
            )
          }),
        )
      },
    }

    return runtime
  })

export interface RunOptions {
  readonly actionExecutor?: ActionExecutor
  readonly approval?: ApprovalHandler
  readonly ci?: boolean
  readonly executor?: CommandExecutor
  readonly env?: string
  readonly event?: WorkflowEventShape
  readonly mode?: WorkflowPlan["mode"]
  readonly onAttempt?: WorkflowAttemptHandler
  /** Required event persistence/reporting. Failure remains authoritative. */
  readonly onEvent?: RuntimeEventHandler
  /** Explicit, bounded presentation-only destinations. Never approval/persistence. */
  readonly observers?: RuntimeObservers
  readonly output?: "inherit" | "silent"
  readonly rerun?: WorkflowRerun
  readonly secrets?: SecretResolver
  readonly source?: SourceService
  readonly workspacePersistence?: WorkspacePersistence
  readonly workspaceFileSystem?: WorkspaceFileSystem
  readonly checkCache?: CheckCache
  readonly stepResultCache?: StepResultCache
  /** Skip check and step-result cache lookups. Results are still recorded. */
  readonly force?: boolean
  readonly workspaceChanges?: WorkspaceChangeProvider
}

export interface RunConfiguration extends RunOptions {
  readonly dispose?: () => Promise<void>
}

const toPlan = (
  workflowId: string,
  runtime: RuntimeShape,
  environment: string,
): WorkflowPlan => {
  const dependencies = new Map<string, Array<string>>()
  for (const edge of runtime.edges) {
    const [parent, child] = edge.split("->") as [string, string]
    const children = dependencies.get(parent) ?? []
    children.push(child)
    dependencies.set(parent, children)
  }

  const after = new Map<string, Array<string>>()
  for (const edge of runtime.afterEdges) {
    const [parent, child] = edge.split("->") as [string, string]
    const children = after.get(parent) ?? []
    children.push(child)
    after.set(parent, children)
  }

  const ordered: Array<RuntimeNode> = []
  const visited = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    const prerequisites = [
      ...(dependencies.get(id) ?? []),
      ...(after.get(id) ?? []),
    ]
    for (const dependency of [...new Set(prerequisites)].sort()) visit(dependency)
    const node = runtime.nodes.get(id)
    if (node) ordered.push(node)
  }
  for (const id of [...runtime.nodes.keys()].sort()) visit(id)

  // An ordering edge that a dependency or another path already implies adds nothing.
  const before = (id: string) => [...(dependencies.get(id) ?? []), ...(after.get(id) ?? [])]
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    from === to || (!seen.has(from) && seen.add(from) && before(from).some((next) => reaches(next, to, seen)))
  const implied = (id: string, target: string) => (dependencies.get(id) ?? []).includes(target) ||
    before(id).some((other) => other !== target && reaches(other, target))

  return {
    workflowId,
    environment,
    mode: runtime.mode,
    nodes: ordered.map((node) => ({
      id: node.id,
      after: [...(after.get(node.id) ?? [])].filter((id) => !implied(node.id, id)).sort(),
      dependencies: [...(dependencies.get(node.id) ?? [])].sort(),
      commands: [...node.commands],
      artifacts: [...node.artifacts],
      ...(node.condition ? { condition: node.condition } : {}),
      ...(node.rollbackFor ? { rollbackFor: node.rollbackFor } : {}),
      ...(node.approval ? { approval: node.approval } : {}),
      optional: runtime.optionalSteps.has(node.id),
      options: runtime.definitions.get(node.id)?.options ?? {},
      secrets: [...node.secrets].sort(),
      status: node.status,
    })),
  }
}

const interpret = <A>(
  workflowDefinition: Workflow<A>,
  mode: WorkflowPlan["mode"],
  options: RunOptions,
) =>
  Effect.gen(function* () {
    const environment = options.env ?? "development"
    const event: WorkflowEventShape = options.event ?? { type: "workflow_dispatch" }
    const emitEvent = makeEventEmitter(options.onEvent, options.observers)
    const startedAt = new Date().toISOString()
    const previous = options.rerun?.previous

    if (previous && previous.workflowId !== workflowDefinition.id) {
      return yield* Effect.fail(new WorkflowPlanError(
        `Cannot rerun ${previous.workflowId} as ${workflowDefinition.id}`,
      ))
    }

    const selection = previous
      ? planRerun(previous.plan, options.rerun?.steps ?? [])
      : undefined
    const attemptNumber = previous ? previous.number + 1 : 1
    const attemptId = `${workflowDefinition.id}:${attemptNumber}:${globalThis.crypto.randomUUID()}`

    yield* emitEvent({
      type: "workflow.started",
      workflowId: workflowDefinition.id,
      environment,
      mode,
      timestamp: new Date().toISOString(),
    })

    const sourceQueries = makeSourceQueries(options.source ?? localSource, {
      executor: options.executor ?? makeLocalCommandExecutor(options.output),
      workflowId: workflowDefinition.id, event, mode,
    })
    const runtime = yield* makeRuntime(
      workflowDefinition.id,
      options.ci ?? (typeof process !== "undefined" && process.env.CI !== undefined),
      mode,
      options.output ?? "inherit",
      emitEvent,
      event,
      options.approval,
      options.executor ?? makeLocalCommandExecutor(options.output),
      options.workspaceFileSystem,
      options.workspacePersistence,
      options.checkCache,
      previous && selection ? { previous, selection } : undefined,
      options.actionExecutor,
      options.stepResultCache,
      options.workspaceChanges,
      options.force,
    )
    const approval: ApprovalService = {
      request: (request) => Effect.gen(function* () {
        const currentRuntime = yield* Runtime
        const stepId = yield* CurrentStep

        return yield* currentRuntime.requestApproval(stepId, request)
      }),
    }
    const secrets: SecretResolver = options.secrets ?? {
      resolve: (name) => {
        const value = typeof process === "undefined" ? undefined : process.env[name]
        return value === undefined
          ? Effect.fail(new SecretError(name))
          : Effect.succeed(Redacted.make(value, { label: name }))
      },
    }
    const result = yield* runtime.root(workflowDefinition.effect.pipe(
      // `Effect.validate` lets concurrent actions finish and fails with every error.
      // A failure shared by several branches is one failure.
      Effect.mapError((error) => Array.isArray(error) && error.length > 0 ? failedTogether(error) : error),
      Effect.catchCauseIf(cause => Cause.hasFails(cause) || Cause.hasDies(cause),
        cause => runtime.unwind(Cause.squash(cause)).pipe(
          Effect.flatMap(() => Effect.failCause(cause)),
        )),
    )).pipe(
      Effect.provideService(Runtime, runtime),
      Effect.provideService(CurrentStep, "$workflow"),
      Effect.provideService(PolicyBody, false),
      Effect.provideService(Attempt, 1),
      Effect.provideService(Source, sourceQueries),
      Effect.provideService(WorkflowEvent, event),
      Effect.provideService(Approval, approval),
      Effect.provideService(SecretStore, secrets),
      Effect.exit,
    )

    const plan = toPlan(
      workflowDefinition.id,
      runtime,
      environment,
    )
    const completedAt = new Date().toISOString()
    const attempt = Object.freeze({
      id: attemptId,
      number: attemptNumber,
      workflowId: workflowDefinition.id,
      ...(previous ? { previousAttemptId: previous.id } : {}),
      requested: Object.freeze([...(selection?.requested ?? [])]),
      plan,
      outputs: Object.freeze(Object.fromEntries(runtime.outputs)),
      conclusion: Exit.isFailure(result) ? "failure" as const : "success" as const,
      startedAt,
      completedAt,
    }) satisfies WorkflowAttempt
    yield* emitEvent({
      type: "workflow.plan",
      workflowId: workflowDefinition.id,
      plan,
      timestamp: new Date().toISOString(),
    })

    if (Exit.isFailure(result)) {
      yield* emitEvent({
        type: "workflow.completed",
        workflowId: workflowDefinition.id,
        conclusion: "failure",
        timestamp: new Date().toISOString(),
      })
      yield* publishAttempt(options.onAttempt, attempt)
      return yield* Effect.failCause(result.cause)
    }

    yield* emitEvent({
      type: "workflow.completed",
      workflowId: workflowDefinition.id,
      conclusion: "success",
      timestamp: new Date().toISOString(),
    })
    yield* publishAttempt(options.onAttempt, attempt)

    return { attempt, plan, value: result.value }
  })

export const run = <A>(workflowDefinition: Workflow<A>, options: RunOptions = {}) =>
  interpret(workflowDefinition, options.mode ?? "execute", options).pipe(
    Effect.tap(({ plan }) => options.output === "silent"
      ? Effect.void
      : Effect.sync(() => console.log(`\n${formatPlan(plan)}`))),
  )

export const runPromise = <A>(workflowDefinition: Workflow<A>, options?: RunOptions) =>
  Effect.runPromise(run(workflowDefinition, options))

/**
 * For CI without an authored workflow: the package manager named by package.json's
 * `packageManager` field, else by a lockfile. An authored workflow names its own.
 */
export const packageManagerOf = (
  workspace: Workspace,
): Effect.Effect<keyof typeof lockedInstall, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
  const manifest = JSON.parse((yield* workspace.readFile("package.json")) ?? "{}") as { readonly packageManager?: string }
  const declared = manifest.packageManager?.split("@")[0]
  if (declared === "npm" || declared === "pnpm" || declared === "yarn" || declared === "bun") return declared
  for (const [name, file] of [["npm", "package-lock.json"], ["pnpm", "pnpm-lock.yaml"], ["yarn", "yarn.lock"], ["bun", "bun.lock"], ["bun", "bun.lockb"]] as const)
    if (yield* workspace.exists(file)) return name
  return yield* Effect.fail(new WorkflowOperationError("Could not detect a JavaScript package manager from packageManager or a lockfile"))
})

/** Each manager's install that fails instead of changing the lockfile. */
export const lockedInstall = {
  npm: "npm ci",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --immutable",
  bun: "bun install --frozen-lockfile",
} as const

/** Expose package scripts and discovered Vite+ tasks as explicitly selectable actions. */
export const fromPackageJson = (manifest: {
  readonly name?: string
  readonly scripts?: Readonly<Record<string, string>>
}, options: {
  readonly tasks?: ReadonlyArray<string>
  /** Local Vite+ prerequisites, used only to describe the plan. Vite+ executes them. */
  readonly taskDependencies?: Readonly<Record<string, ReadonlyArray<string>>>
} = {}) => {
  const tasks = new Set(options.tasks)
  const scripts = Object.keys(manifest.scripts ?? {})
  const duplicate = scripts.find(name => tasks.has(name))
  if (duplicate) throw new Error(`Task ${duplicate} is defined in both package.json and Vite+ run.tasks`)
  const names = [...scripts, ...tasks]
  if (names.length === 0) {
    throw new Error("Zero-config CI found no package.json scripts or Vite+ run.tasks")
  }

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const validateDependencies = (name: string): void => {
    if (visiting.has(name)) throw new Error(`Circular Vite+ task dependency: ${name}`)
    if (visited.has(name)) return
    if (!names.includes(name)) throw new Error(`Unknown Vite+ task dependency: ${name}`)
    visiting.add(name)
    for (const dependency of options.taskDependencies?.[name] ?? []) validateDependencies(dependency)
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of names) validateDependencies(name)

  const privateName = (name: string): string => names.includes(name) ? privateName(`$${name}`) : name
  const checkout = action(privateName("checkout"), function* () {
    const source = yield* Source
    return () => source.checkout
  })
  const install = action(privateName("install"), () => function* () {
    const workspace = yield* checkout()
    return yield* workspace.exec(lockedInstall[yield* packageManagerOf(workspace)], { cache: false })
  })
  const actions: Record<string, () => Effect.Effect<Workspace, unknown, Runtime | CurrentStep>> = Object.fromEntries(names.map((name) => [name,
    action(name, () => function* () {
      const mode = yield* executionMode
      if (mode === "plan") {
        yield* Effect.forEach(options.taskDependencies?.[name] ?? [], (dependency) => actions[dependency]!(),
          { concurrency: "unbounded", discard: true })
      }
      const workspace = yield* install()
      // Only Vite+ runs tasks; workspace.exec caches scripts on its own, through Vite+ where it can.
      if (tasks.has(name)) return yield* vitePlusRun(workspace, name, true)
      const manager = yield* packageManagerOf(workspace)
      const cmd = process.env.comspec || "cmd.exe"
      if (workspace.kind !== "local" || process.platform !== "win32" || !/^(?:.*\\)?cmd(?:\.exe)?$/i.test(cmd)) {
        return yield* workspace.exec(`${manager} run ${shellWord(name)}`)
      }
      const unrepresentable = /["\\\x00-\x1f]|%[^%]*%/.test(name)
      if (unrepresentable && mode === "execute") {
        return yield* Effect.fail(new WorkflowOperationError(`Cannot run package script with unsupported cmd.exe characters: ${JSON.stringify(name)}`))
      }
      const script = unrepresentable ? JSON.stringify(name) : `"${name}"`
      return yield* workspace.exec(`${manager} run ${script}`, { cache: false, [literalCmd]: cmd })
    }),
  ]))

  return {
    requiresTarget: true,
    actions,
    /** Shared preparation for trusted runner-added checks; not a CLI target. */
    checkout,
    workflow: workflow(manifest.name ?? "ci", function* () {
      if ((yield* executionMode) === "execute") return yield* Effect.fail(
        new WorkflowOperationError("Auto-discovered projects require an explicit action; choose from the discovered actions"),
      )
      // Package scripts are independent goals.
      const workspaces = yield* Effect.forEach(names, (name) => actions[name]!(), { concurrency: "unbounded" })
      return workspaces.at(-1)
    }),
  }
}
