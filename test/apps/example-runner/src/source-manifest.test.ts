import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { readSourceManifest } from "./source-manifest.ts"

const revision = "a".repeat(40)
const repository = "https://github.com/ericclemmons/effect-ci.git"

test("hosted inference pins discovery to the requested source and shares the CLI graph", async () => {
  const manifest = await readSourceManifest({ repository, revision }, "examples/zero-config", async (url, options) => {
    assert.equal(url, `https://raw.githubusercontent.com/ericclemmons/effect-ci/${revision}/examples/zero-config/package.json`)
    assert.equal(options?.redirect, "manual")
    return Response.json({ name: "fixture", scripts: { lint: "node --check src.js", build: "node build.js", deploy: "node deploy.js" } })
  })
  const inferred = CI.fromPackageJson(manifest)
  assert.deepEqual(Object.keys(inferred.actions), ["lint", "build", "deploy"])
  await assert.rejects(CI.runPromise(inferred.workflow, { output: "silent" }), /require an explicit action/)
  const result = await CI.runPromise(inferred.workflow, { mode: "plan", output: "silent" })
  assert.deepEqual(result.plan.nodes.map((node) => node.id), ["checkout", "install", "build", "deploy", "lint"])
  // Scripts are independent goals; none is ordered after another.
  assert.deepEqual(result.plan.nodes.find((node) => node.id === "build")?.dependencies, ["install"])
})

test("hosted manifest discovery rejects mutable revisions and unsafe sources before fetching", async () => {
  const neverFetch: typeof fetch = async () => { throw new Error("must not fetch") }
  for (const source of [
    { repository, revision: "main" },
    { repository: "https://example.com/owner/repo", revision },
    { repository: "https://user:secret@github.com/owner/repo", revision },
  ]) {
    await assert.rejects(readSourceManifest(source, "examples/zero-config", neverFetch), /Hosted discovery requires/)
  }
  await assert.rejects(readSourceManifest({ repository, revision }, "../outside", neverFetch), /Hosted discovery requires/)
})

test("an inferred package script runs by its exact name", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-script-name-"))
  const script = "check team's docs"
  const hashScript = "lint#docs"
  const manifest = {
    name: "fixture",
    scripts: {
      [script]: "node -e \"require('node:fs').writeFileSync('result.txt', 'checked')\"",
      [hashScript]: "node -e \"require('node:fs').writeFileSync('hash.txt', 'checked')\"",
    },
  }
  try {
    writeFileSync(join(project, "package.json"), JSON.stringify(manifest))
    writeFileSync(join(project, "package-lock.json"), JSON.stringify({
      name: manifest.name, lockfileVersion: 3, packages: { "": { name: manifest.name } },
    }))
    const inferred = CI.fromPackageJson(manifest)
    for (const name of [script, hashScript]) {
      await CI.runPromise(CI.workflow("run inferred script", inferred.actions[name]!), {
        force: true,
        output: "silent",
        source: { checkout: Effect.succeed(CI.Workspace.local(project)) },
      })
    }
    assert.equal(readFileSync(join(project, "result.txt"), "utf8"), "checked")
    assert.equal(readFileSync(join(project, "hash.txt"), "utf8"), "checked")
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test("invalid manifests and missing actions fail explicitly", async () => {
  await assert.rejects(readSourceManifest({ repository, revision }, "examples/zero-config", async () =>
    Response.json({ scripts: { lint: false } })), /Invalid package scripts/)
  assert.throws(() => CI.fromPackageJson({ scripts: {} }), /no package.json scripts/)
})

test("Workers-compatible fetch rejects redirects without following them", async () => {
  let calls = 0
  await assert.rejects(readSourceManifest({ repository, revision }, "examples/zero-config", async (_url, options) => {
    calls++
    if (options?.redirect === "error") throw new TypeError("Invalid redirect value")
    assert.equal(options?.redirect, "manual")
    return new Response(null, { status: 302, headers: { location: "https://example.com" } })
  }), /Source manifest fetch failed: 302/)
  assert.equal(calls, 1)
})
