// @effect-diagnostics nodeBuiltinImport:off
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";

import { ProjectId, ThreadId } from "@t3tools/contracts";
import {
  buildInteractiveArtifactProcessEnv,
  InteractiveArtifactBridgeRuntime,
} from "./InteractiveArtifactBridgeRuntime.ts";

const THREAD_ID = ThreadId.make("thread-interactive-artifact-test");
const PROJECT_ID = ProjectId.make("project-interactive-artifact-test");

async function makeRuntime(
  options: {
    readonly processEnv?: NodeJS.ProcessEnv;
    readonly additionalProcessPathEntries?: ReadonlyArray<string>;
  } = {},
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3-artifact-runtime-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, "hello.txt"), "hello", "utf8");
  const runtime = new InteractiveArtifactBridgeRuntime({
    stateDir: path.join(tempDir, "state"),
    fallbackWorkspaceRoot: workspaceRoot,
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
    ...(options.additionalProcessPathEntries
      ? { additionalProcessPathEntries: options.additionalProcessPathEntries }
      : {}),
    lookupThreadWorkspace: async (threadId) =>
      threadId === THREAD_ID
        ? {
            threadId: THREAD_ID,
            projectId: PROJECT_ID,
            workspaceRoot,
            worktreePath: null,
          }
        : null,
  });
  return { runtime, workspaceRoot };
}

function files(manifest: Record<string, unknown>) {
  return {
    "manifest.json": JSON.stringify({
      schemaVersion: 1,
      title: "Test artifact",
      entrypoint: "index.html",
      initialState: { count: 1 },
      ...manifest,
    }),
    "index.html": "<!doctype html><html><head></head><body></body></html>",
  };
}

async function register(
  manifest: Record<string, unknown>,
  options: {
    readonly processEnv?: NodeJS.ProcessEnv;
    readonly additionalProcessPathEntries?: ReadonlyArray<string>;
  } = {},
) {
  const { runtime, workspaceRoot } = await makeRuntime(options);
  const registered = await runtime.register({
    threadId: THREAD_ID,
    turnId: null,
    title: "Test artifact",
    files: files(manifest),
  });
  return { runtime, workspaceRoot, artifactId: registered.artifact.id };
}

describe("InteractiveArtifactBridgeRuntime", () => {
  it("adds common developer tool directories to bridge process PATH", () => {
    const env = buildInteractiveArtifactProcessEnv({ PATH: "/custom/bin" });

    assert.equal(
      env.PATH,
      [
        "/custom/bin",
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/local/sbin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ].join(path.delimiter),
    );
  });

  it("allows listing the active root with an empty or dot path", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "fs",
          label: "List files",
          scope: { operations: ["list"], roots: ["$activeRoot"] },
          approval: "never",
          limits: { maxListingCount: 100 },
        },
      ],
    });

    const dotResult = (await runtime.call({
      artifactId,
      method: "fs.list",
      input: { path: "." },
    })) as Array<{ name: string; path: string }>;
    const emptyResult = (await runtime.call({
      artifactId,
      method: "fs.list",
      input: { path: "" },
    })) as Array<{ name: string; path: string }>;

    assert.deepEqual(
      dotResult.map((entry) => entry.path),
      emptyResult.map((entry) => entry.path),
    );
    assert.ok(dotResult.some((entry) => entry.name === "hello.txt" && entry.path === "hello.txt"));
  });

  it("confines filesystem reads to allowed roots", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "fs",
          label: "Read files",
          scope: { operations: ["readText"], roots: ["$activeRoot"] },
          approval: "never",
          limits: { maxReadBytes: 1024 },
        },
      ],
    });

    assert.equal(
      await runtime.call({ artifactId, method: "fs.readText", input: { path: "hello.txt" } }),
      "hello",
    );
    await assert.rejects(() =>
      runtime.call({ artifactId, method: "fs.readText", input: { path: "../secret.txt" } }),
    );
  });

  it("scopes file URL tokens to the issuing artifact", async () => {
    const { runtime, artifactId, workspaceRoot } = await register({
      permissions: [
        {
          kind: "fs",
          label: "File URLs",
          scope: { operations: ["url"], roots: ["$activeRoot"] },
          approval: "never",
          limits: {},
        },
      ],
    });

    const url = await runtime.call({ artifactId, method: "fs.url", input: { path: "hello.txt" } });
    assert.equal(typeof url, "string");
    const token = String(url).split("/").at(-1);
    assert.ok(token);
    assert.equal(await runtime.resolveFileUrlToken(token), path.join(workspaceRoot, "hello.txt"));
    assert.equal(await runtime.resolveFileUrlToken("missing"), null);
  });

  it("enforces process command allowlists and output limits", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Run commands",
          scope: { commands: ["node", "true"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 20 },
        },
      ],
    });

    await assert.rejects(() =>
      runtime.call({ artifactId, method: "process.run", input: { command: "sh", args: [] } }),
    );
    const result = await runtime.call({
      artifactId,
      method: "process.run",
      input: { command: "node", args: ["-e", "process.stdout.write('ok')"] },
    });
    assert.equal((result as { stdout: string }).stdout, "ok");
  });

  it("resolves relative process cwd values inside the active root", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Run commands",
          scope: { commands: ["node", "true"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 100 },
        },
      ],
    });

    const result = await runtime.call({
      artifactId,
      method: "process.run",
      input: {
        command: "node",
        args: ["-e", "process.stdout.write(require('node:path').basename(process.cwd()))"],
        cwd: "$activeRoot",
      },
    });

    assert.equal((result as { stdout: string }).stdout, "workspace");
  });

  it("accepts simple and aliased process command inputs", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Run commands",
          scope: { commands: ["node", "true"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 100 },
        },
      ],
    });

    const stringResult = await runtime.call({
      artifactId,
      method: "process.run",
      input: "true",
    });
    const aliasResult = await runtime.call({
      artifactId,
      method: "process.run",
      input: { cmd: "node", arguments: ["-e", "process.stdout.write('alias')"] },
    });

    assert.equal((stringResult as { exitCode: number }).exitCode, 0);
    assert.equal((aliasResult as { stdout: string }).stdout, "alias");
  });

  it("finds allowlisted process commands from augmented PATH entries", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3-artifact-runtime-bin-"));
    const binDir = path.join(tempDir, "bin");
    const targetDir = path.join(tempDir, "target");
    const commandPath = path.join(binDir, "t3-action-tool");
    const targetPath = path.join(targetDir, "t3-action-tool");
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(targetPath, "#!/bin/sh\nprintf augmented-path\n", "utf8");
    await fs.chmod(targetPath, 0o755);
    await fs.symlink(targetPath, commandPath);

    const { runtime, artifactId } = await register(
      {
        permissions: [
          {
            kind: "process",
            label: "Run commands",
            scope: { commands: ["t3-action-tool"], cwdRoots: ["$activeRoot"] },
            approval: "never",
            limits: { maxRuntimeMs: 1000, maxOutputBytes: 100 },
          },
        ],
      },
      { processEnv: { PATH: "/usr/bin:/bin" }, additionalProcessPathEntries: [binDir] },
    );

    const result = await runtime.call({
      artifactId,
      method: "process.run",
      input: { command: "t3-action-tool" },
    });

    assert.equal((result as { stdout: string }).stdout, "augmented-path");
  });

  it("reports missing process cwd before spawning", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Run commands",
          scope: { commands: ["true"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 100 },
        },
      ],
    });

    await assert.rejects(
      () =>
        runtime.call({
          artifactId,
          method: "process.run",
          input: { command: "true", cwd: "missing-dir" },
        }),
      /Process cwd does not exist/,
    );
  });

  it("streams process output emitted immediately after startup", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Stream commands",
          scope: { commands: ["node"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 1024 },
        },
      ],
    });

    const events = [];
    for await (const event of runtime.streamProcess({
      artifactId,
      input: { command: "node", args: ["-e", "process.stdout.write('started')"] },
    })) {
      events.push(event);
    }

    assert.ok(events.some((event) => event.kind === "stdout" && event.data === "started"));
    assert.ok(events.some((event) => event.kind === "exit" && event.exitCode === 0));
  });

  it("streams process startup failures as stderr and exit events", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "process",
          label: "Stream commands",
          scope: { commands: ["node"], cwdRoots: ["$activeRoot"] },
          approval: "never",
          limits: { maxRuntimeMs: 1000, maxOutputBytes: 1024 },
        },
      ],
    });

    const events = [];
    for await (const event of runtime.streamProcess({
      artifactId,
      input: { command: "sh", args: [] },
    })) {
      events.push(event);
    }

    assert.ok(
      events.some(
        (event) =>
          event.kind === "stderr" &&
          typeof event.data === "string" &&
          event.data.includes("not allowed"),
      ),
    );
    assert.ok(events.some((event) => event.kind === "exit" && event.signal === "error"));
  });

  it("persists state mutations in the registered artifact", async () => {
    const { runtime, artifactId } = await register({
      permissions: [
        {
          kind: "state",
          label: "State",
          scope: {},
          approval: "never",
          limits: { maxStateBytes: 1024 },
        },
      ],
    });

    await runtime.call({ artifactId, method: "state.patch", input: { count: 2 } });
    assert.deepEqual(await runtime.call({ artifactId, method: "state.get", input: null }), {
      count: 2,
    });
  });
});
