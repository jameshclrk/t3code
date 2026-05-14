// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import type {
  InteractiveArtifact,
  InteractiveArtifactBridgeCallInput,
  InteractiveArtifactManifest,
  InteractiveArtifactPermission,
  InteractiveArtifactProcessStreamEvent,
  InteractiveArtifactProcessStreamInput,
  InteractiveArtifactRegisterInput,
  InteractiveArtifactRegisterResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { InteractiveArtifactManifest as InteractiveArtifactManifestSchema } from "@t3tools/contracts";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as Schema from "effect/Schema";

interface ThreadWorkspace {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly workspaceRoot: string;
}

interface RuntimeInput {
  readonly stateDir: string;
  readonly fallbackWorkspaceRoot: string;
  readonly lookupThreadWorkspace: (threadId: ThreadId) => Promise<ThreadWorkspace | null>;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly additionalProcessPathEntries?: ReadonlyArray<string>;
  readonly emitActivity?: (input: {
    readonly threadId: ThreadId;
    readonly artifactId: string;
    readonly kind: string;
    readonly summary: string;
    readonly payload: Record<string, unknown>;
    readonly tone: "info" | "tool" | "error";
  }) => Promise<void>;
}

interface RegisteredArtifact {
  artifact: InteractiveArtifact;
  files: Record<string, string>;
  rootPath: string;
  activeRoot: string;
  height: number | null;
}

interface FileUrlToken {
  readonly artifactId: string;
  readonly filePath: string;
}

interface RunningProcess {
  readonly artifactId: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly output: string[];
  readonly startedAt: number;
  ended: boolean;
}

const MAX_OUTPUT_BYTES_DEFAULT = 512 * 1024;
const MAX_RUNTIME_MS_DEFAULT = 30_000;
const MAX_READ_BYTES_DEFAULT = 256 * 1024;
const MAX_LISTING_COUNT_DEFAULT = 500;
const DEFAULT_PROCESS_PATH_ENTRIES = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];
const decodeInteractiveArtifactManifest = Schema.decodeUnknownSync(
  InteractiveArtifactManifestSchema,
);

function nowIso() {
  return new Date().toISOString();
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === "string") ? value : null;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readProcessRequest(rawInput: unknown) {
  if (typeof rawInput === "string") {
    return { input: {}, command: rawInput, args: [] };
  }
  const input = isRecord(rawInput) ? rawInput : {};
  const command =
    typeof input.command === "string"
      ? input.command
      : typeof input.cmd === "string"
        ? input.cmd
        : typeof input.executable === "string"
          ? input.executable
          : "";
  const args = readStringArray(input.args) ?? readStringArray(input.arguments) ?? [];
  return { input, command, args };
}

export function buildInteractiveArtifactProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  additionalPathEntries: ReadonlyArray<string> = [],
): NodeJS.ProcessEnv {
  const pathEntries = [
    ...(baseEnv.PATH?.split(path.delimiter).filter(Boolean) ?? []),
    ...DEFAULT_PROCESS_PATH_ENTRIES,
    ...additionalPathEntries,
  ];
  return {
    ...baseEnv,
    PATH: [...new Set(pathEntries)].join(path.delimiter),
  };
}

async function resolveProcessCommand(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (command.includes("/") || command.includes("\\")) {
    try {
      await fs.access(command);
      return await fs.realpath(command);
    } catch {
      throw new Error(`Command executable was not found: ${command}`);
    }
  }
  const pathEntries = env.PATH?.split(path.delimiter).filter(Boolean) ?? [];
  for (const entry of pathEntries) {
    const candidate = path.join(entry, command);
    try {
      await fs.access(candidate);
      return await fs.realpath(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  return command;
}

async function assertProcessCwdExists(cwd: string) {
  let stat;
  try {
    stat = await fs.stat(cwd);
  } catch {
    throw new Error(`Process cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Process cwd is not a directory: ${cwd}`);
  }
}

function normalizeRelativePath(input: unknown): string {
  if (typeof input !== "string" || input.includes("\0")) {
    throw new Error("Path must be a string.");
  }
  if (input.trim() === "" || input === ".") return "";
  const normalized = path.normalize(input).replace(/^[/\\]+/, "");
  if (normalized === ".") return "";
  if (normalized.startsWith("..") || path.isAbsolute(input)) {
    throw new Error("Path must stay within an allowed root.");
  }
  return normalized;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  return (
    resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  );
}

function simpleGlobMatches(pattern: string, relativePath: string): boolean {
  if (pattern === "**" || pattern === "**/*") return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`).test(relativePath);
}

function isPathAllowedByGlobs(relativePath: string, scope: Record<string, unknown>): boolean {
  const include = readStringArray(scope.includeGlobs ?? scope.include) ?? ["**/*", "**"];
  const exclude = readStringArray(scope.excludeGlobs ?? scope.exclude) ?? [];
  return (
    include.some((pattern) => simpleGlobMatches(pattern, relativePath)) &&
    !exclude.some((pattern) => simpleGlobMatches(pattern, relativePath))
  );
}

function permissionFor(
  manifest: InteractiveArtifactManifest,
  kind: "fs" | "process" | "state" | "artifact",
) {
  return manifest.permissions.find((permission) => permission.kind === kind) ?? null;
}

export class InteractiveArtifactBridgeRuntime {
  readonly #artifacts = new Map<string, RegisteredArtifact>();
  readonly #fileTokens = new Map<string, FileUrlToken>();
  readonly #processes = new Map<string, RunningProcess>();
  readonly #emitter = new EventEmitter();
  readonly #stateDir: string;
  readonly #fallbackWorkspaceRoot: string;
  readonly #lookupThreadWorkspace: RuntimeInput["lookupThreadWorkspace"];
  readonly #emitActivity: RuntimeInput["emitActivity"];
  readonly #processEnv: NodeJS.ProcessEnv;
  readonly #additionalProcessPathEntries: ReadonlyArray<string>;

  constructor(input: RuntimeInput) {
    this.#stateDir = input.stateDir;
    this.#fallbackWorkspaceRoot = input.fallbackWorkspaceRoot;
    this.#lookupThreadWorkspace = input.lookupThreadWorkspace;
    this.#emitActivity = input.emitActivity;
    this.#processEnv = input.processEnv ?? process.env;
    this.#additionalProcessPathEntries = input.additionalProcessPathEntries ?? [];
  }

  async register(
    input: InteractiveArtifactRegisterInput,
  ): Promise<InteractiveArtifactRegisterResult> {
    const manifestText = input.files["manifest.json"];
    if (!manifestText) {
      throw new Error("Interactive artifact is missing manifest.json.");
    }
    const manifest = decodeInteractiveArtifactManifest(JSON.parse(manifestText));
    if (!input.files[manifest.entrypoint]) {
      throw new Error(`Interactive artifact entrypoint '${manifest.entrypoint}' was not provided.`);
    }

    const workspace = await this.#lookupThreadWorkspace(input.threadId);
    if (!workspace) {
      throw new Error(`Thread ${input.threadId} was not found.`);
    }
    const activeRoot =
      workspace.worktreePath ?? workspace.workspaceRoot ?? this.#fallbackWorkspaceRoot;
    const artifactId = `artifact-${crypto.randomUUID()}`;
    const rootPath = path.join(this.#stateDir, "interactive-artifacts", artifactId);
    await fs.mkdir(rootPath, { recursive: true });
    for (const [relativePath, content] of Object.entries(input.files)) {
      const normalized = normalizeRelativePath(relativePath);
      const targetPath = path.resolve(rootPath, normalized);
      if (!isWithinRoot(targetPath, rootPath)) {
        throw new Error("Artifact file path must stay within artifact storage.");
      }
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, content, "utf8");
    }

    const createdAt = nowIso();
    const artifact: InteractiveArtifact = {
      id: artifactId,
      threadId: input.threadId,
      turnId: input.turnId,
      title: input.title,
      status: "ready",
      entrypointPath: manifest.entrypoint,
      assetBasePath: rootPath,
      manifest,
      state: manifest.initialState,
      lastError: null,
      createdAt,
      updatedAt: createdAt,
    };
    this.#artifacts.set(artifactId, {
      artifact,
      files: { ...input.files },
      rootPath,
      activeRoot,
      height: null,
    });
    await this.#persistState(artifactId);

    return {
      artifact,
      html: buildArtifactHtml(input.files, manifest),
    };
  }

  async call(input: InteractiveArtifactBridgeCallInput): Promise<unknown> {
    const registered = this.#requireArtifact(input.artifactId);
    const [kind] = input.method.split(".") as ["fs" | "process" | "state" | "artifact", string];
    if (!permissionFor(registered.artifact.manifest, kind)) {
      throw new Error(`Artifact does not have '${kind}' permission.`);
    }

    switch (input.method) {
      case "fs.list":
        return await this.#list(registered, input.input);
      case "fs.stat":
        return await this.#stat(registered, input.input);
      case "fs.readText":
        return await this.#readText(registered, input.input);
      case "fs.writeText":
        return await this.#writeText(registered, input.input);
      case "fs.url":
        return this.#fileUrl(registered, input.input);
      case "process.run":
        return await this.#runProcess(registered, input.input, null);
      case "process.cancel":
        return this.cancelProcess(registered.artifact.id, input.input);
      case "state.get":
        return registered.artifact.state;
      case "state.set":
        registered.artifact = { ...registered.artifact, state: input.input, updatedAt: nowIso() };
        await this.#persistState(registered.artifact.id);
        return registered.artifact.state;
      case "state.patch":
        registered.artifact = {
          ...registered.artifact,
          state: {
            ...(isRecord(registered.artifact.state) ? registered.artifact.state : {}),
            ...(isRecord(input.input) ? input.input : {}),
          },
          updatedAt: nowIso(),
        };
        await this.#persistState(registered.artifact.id);
        return registered.artifact.state;
      case "artifact.log":
        await this.#activity(
          registered,
          "interactive-artifact.log",
          "Artifact log",
          input.input,
          "info",
        );
        return null;
      case "artifact.complete":
        registered.artifact = { ...registered.artifact, status: "completed", updatedAt: nowIso() };
        await this.#activity(
          registered,
          "interactive-artifact.completed",
          "Artifact completed",
          input.input,
          "info",
        );
        return null;
      case "artifact.fail":
        registered.artifact = {
          ...registered.artifact,
          status: "failed",
          lastError: typeof input.input === "string" ? input.input : JSON.stringify(input.input),
          updatedAt: nowIso(),
        };
        await this.#activity(
          registered,
          "interactive-artifact.failed",
          "Artifact failed",
          input.input,
          "error",
        );
        return null;
      case "artifact.setHeight":
        registered.height = Math.max(160, Math.min(1200, Number(input.input) || 360));
        return { height: registered.height };
    }
  }

  streamProcess(
    input: InteractiveArtifactProcessStreamInput,
  ): AsyncIterable<InteractiveArtifactProcessStreamEvent> {
    const registered = this.#requireArtifact(input.artifactId);
    if (!permissionFor(registered.artifact.manifest, "process")) {
      throw new Error("Artifact does not have 'process' permission.");
    }
    const runId = `run-${crypto.randomUUID()}`;

    const emitter = this.#emitter;
    const run = () =>
      this.#runProcess(registered, input.input, runId).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.#emitProcess({ kind: "stderr", runId, data: `${message}\n` });
        this.#emitProcess({ kind: "exit", runId, exitCode: null, signal: "error" });
      });

    return {
      async *[Symbol.asyncIterator]() {
        const queue: InteractiveArtifactProcessStreamEvent[] = [];
        let done = false;
        const onEvent = (event: InteractiveArtifactProcessStreamEvent) => {
          if (event.runId !== runId) return;
          queue.push(event);
          if (event.kind === "exit") done = true;
        };
        emitter.on("process", onEvent);
        void run();
        try {
          for (;;) {
            if (done && queue.length === 0) break;
            const event = queue.shift();
            if (event) {
              yield event;
              continue;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        } finally {
          emitter.off("process", onEvent);
        }
      },
    };
  }

  async resolveFileUrlToken(token: string): Promise<string | null> {
    const entry = this.#fileTokens.get(token);
    if (!entry) return null;
    const registered = this.#artifacts.get(entry.artifactId);
    if (!registered) return null;
    return isWithinRoot(entry.filePath, registered.activeRoot) ? entry.filePath : null;
  }

  markRunningProcessesInterrupted() {
    for (const [runId, entry] of this.#processes) {
      if (!entry.ended) {
        entry.child.kill("SIGTERM");
        this.#emitProcess({ kind: "exit", runId, exitCode: null, signal: "SIGTERM" });
      }
      this.#processes.delete(runId);
    }
  }

  #requireArtifact(artifactId: string): RegisteredArtifact {
    const registered = this.#artifacts.get(artifactId);
    if (!registered) throw new Error(`Interactive artifact ${artifactId} was not found.`);
    return registered;
  }

  #fsPermission(registered: RegisteredArtifact, operation: string) {
    const permission = permissionFor(registered.artifact.manifest, "fs");
    if (!permission) throw new Error("Artifact does not have 'fs' permission.");
    const operations = readStringArray(permission.scope.operations) ?? [
      "list",
      "stat",
      "readText",
      "url",
    ];
    if (!operations.includes(operation)) {
      throw new Error(`Filesystem operation '${operation}' is not allowed.`);
    }
    return permission;
  }

  #resolveFsPath(registered: RegisteredArtifact, rawInput: unknown, operation: string) {
    const permission = this.#fsPermission(registered, operation);
    const input = isRecord(rawInput) ? rawInput : {};
    const relativePath = normalizeRelativePath(input.path ?? ".");
    if (!isPathAllowedByGlobs(relativePath, permission.scope)) {
      throw new Error("Path is blocked by artifact filesystem globs.");
    }
    const allowedRoots = readStringArray(permission.scope.roots) ?? [registered.activeRoot];
    const roots = allowedRoots.map((root) =>
      root === "$threadRoot" || root === "$activeRoot" ? registered.activeRoot : root,
    );
    for (const root of roots) {
      const candidate = path.resolve(root, relativePath);
      if (isWithinRoot(candidate, root)) {
        return { permission, relativePath, filePath: candidate };
      }
    }
    throw new Error("Path must stay within an allowed root.");
  }

  async #list(registered: RegisteredArtifact, rawInput: unknown) {
    const { permission, filePath, relativePath } = this.#resolveFsPath(
      registered,
      rawInput,
      "list",
    );
    const maxListingCount = readNumber(
      permission.limits.maxListingCount,
      MAX_LISTING_COUNT_DEFAULT,
    );
    const entries = await fs.readdir(filePath, { withFileTypes: true });
    return entries.slice(0, maxListingCount).map((entry) => ({
      name: entry.name,
      path: path.posix.join(relativePath.split(path.sep).join("/"), entry.name),
      kind: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
    }));
  }

  async #stat(registered: RegisteredArtifact, rawInput: unknown) {
    const { filePath } = this.#resolveFsPath(registered, rawInput, "stat");
    const stat = await fs.stat(filePath);
    return {
      kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  async #readText(registered: RegisteredArtifact, rawInput: unknown) {
    const { permission, filePath } = this.#resolveFsPath(registered, rawInput, "readText");
    const maxReadBytes = readNumber(permission.limits.maxReadBytes, MAX_READ_BYTES_DEFAULT);
    const stat = await fs.stat(filePath);
    if (stat.size > maxReadBytes) {
      throw new Error(`File exceeds maxReadBytes limit (${maxReadBytes}).`);
    }
    return await fs.readFile(filePath, "utf8");
  }

  async #writeText(registered: RegisteredArtifact, rawInput: unknown) {
    const { filePath } = this.#resolveFsPath(registered, rawInput, "writeText");
    const input = isRecord(rawInput) ? rawInput : {};
    if (typeof input.text !== "string") throw new Error("writeText requires text.");
    await fs.writeFile(filePath, input.text, "utf8");
    return { ok: true };
  }

  #fileUrl(registered: RegisteredArtifact, rawInput: unknown) {
    const { filePath } = this.#resolveFsPath(registered, rawInput, "url");
    const token = crypto.randomUUID();
    this.#fileTokens.set(token, { artifactId: registered.artifact.id, filePath });
    return `/api/interactive-artifacts/file/${token}`;
  }

  #processPermission(registered: RegisteredArtifact) {
    const permission = permissionFor(registered.artifact.manifest, "process");
    if (!permission) throw new Error("Artifact does not have 'process' permission.");
    return permission;
  }

  #resolveProcessCwd(
    registered: RegisteredArtifact,
    permission: InteractiveArtifactPermission,
    cwd: unknown,
  ) {
    const requestedCwd = typeof cwd === "string" ? cwd : "";
    const resolvedCwd = requestedCwd
      ? requestedCwd === "$threadRoot" || requestedCwd === "$activeRoot"
        ? registered.activeRoot
        : path.isAbsolute(requestedCwd)
          ? path.resolve(requestedCwd)
          : path.resolve(registered.activeRoot, normalizeRelativePath(requestedCwd))
      : registered.activeRoot;
    const cwdRoots = readStringArray(permission.scope.cwdRoots) ?? ["$activeRoot"];
    const roots = cwdRoots.map((root) => {
      if (root === "$threadRoot" || root === "$activeRoot") return registered.activeRoot;
      return path.isAbsolute(root)
        ? path.resolve(root)
        : path.resolve(registered.activeRoot, normalizeRelativePath(root));
    });
    if (roots.some((root) => isWithinRoot(resolvedCwd, root))) {
      return resolvedCwd;
    }
    throw new Error("Process cwd must stay within an allowed root.");
  }

  async #runProcess(registered: RegisteredArtifact, rawInput: unknown, forcedRunId: string | null) {
    const permission = this.#processPermission(registered);
    const { input, command, args } = readProcessRequest(rawInput);
    if (!command) throw new Error("process.run requires command.");
    const allowedCommands = readStringArray(permission.scope.commands) ?? [];
    if (!allowedCommands.includes(command)) {
      throw new Error(`Command '${command}' is not allowed.`);
    }
    const shell = readBoolean(input.shell, false);
    const shellAllowed = readBoolean(permission.scope.shell, false);
    if (shell && !shellAllowed) {
      throw new Error("Shell execution is not allowed.");
    }
    const cwd = this.#resolveProcessCwd(registered, permission, input.cwd);

    const maxRuntimeMs = readNumber(permission.limits.maxRuntimeMs, MAX_RUNTIME_MS_DEFAULT);
    const maxOutputBytes = readNumber(permission.limits.maxOutputBytes, MAX_OUTPUT_BYTES_DEFAULT);
    const runId = forcedRunId ?? `run-${crypto.randomUUID()}`;
    const env = buildInteractiveArtifactProcessEnv(
      this.#processEnv,
      this.#additionalProcessPathEntries,
    );
    const resolvedCommand = await resolveProcessCommand(command, env);
    await assertProcessCwdExists(cwd);
    const child = spawn(resolvedCommand, args, {
      cwd,
      shell,
      env,
      stdio: "pipe",
    });
    const running: RunningProcess = {
      artifactId: registered.artifact.id,
      child,
      output: [],
      startedAt: Date.now(),
      ended: false,
    };
    this.#processes.set(runId, running);
    let outputBytes = 0;
    const timer = setTimeout(() => {
      if (!running.ended) child.kill("SIGTERM");
    }, maxRuntimeMs);

    return await new Promise((resolve, reject) => {
      const append = (kind: "stdout" | "stderr", chunk: Buffer) => {
        outputBytes += chunk.byteLength;
        if (outputBytes > maxOutputBytes) {
          child.kill("SIGTERM");
          return;
        }
        const data = chunk.toString("utf8");
        running.output.push(data);
        this.#emitProcess({ kind, runId, data });
      };
      child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
      child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        running.ended = true;
        this.#processes.delete(runId);
        reject(error);
      });
      child.on("close", (exitCode, signal) => {
        clearTimeout(timer);
        running.ended = true;
        this.#processes.delete(runId);
        this.#emitProcess({ kind: "exit", runId, exitCode, signal });
        resolve({
          runId,
          exitCode,
          signal,
          stdout: running.output.join(""),
          timedOut: Date.now() - running.startedAt >= maxRuntimeMs,
          outputTruncated: outputBytes > maxOutputBytes,
        });
      });
    });
  }

  cancelProcess(artifactId: string, rawInput: unknown) {
    const input = isRecord(rawInput) ? rawInput : {};
    const runId = typeof input.runId === "string" ? input.runId : "";
    const running = this.#processes.get(runId);
    if (!running || running.artifactId !== artifactId) {
      throw new Error("Process run was not found for this artifact.");
    }
    running.child.kill("SIGTERM");
    return { ok: true };
  }

  async #persistState(artifactId: string) {
    const registered = this.#requireArtifact(artifactId);
    const statePath = path.join(registered.rootPath, "state.json");
    await fs.writeFile(statePath, JSON.stringify(registered.artifact.state), "utf8");
  }

  #emitProcess(event: InteractiveArtifactProcessStreamEvent) {
    this.#emitter.emit("process", event);
  }

  async #activity(
    registered: RegisteredArtifact,
    kind: string,
    summary: string,
    input: unknown,
    tone: "info" | "tool" | "error",
  ) {
    await this.#emitActivity?.({
      threadId: registered.artifact.threadId,
      artifactId: registered.artifact.id,
      kind,
      summary,
      payload: isRecord(input) ? input : { value: input },
      tone,
    });
  }
}

export function buildArtifactHtml(
  files: Record<string, string>,
  manifest: InteractiveArtifactManifest,
): string {
  const entrypoint = files[manifest.entrypoint] ?? "";
  const css = Object.entries(files)
    .filter(([name]) => name.endsWith(".css"))
    .map(([, content]) => `<style>${content}</style>`)
    .join("\n");
  const js = Object.entries(files)
    .filter(([name]) => name.endsWith(".js"))
    .map(([, content]) => `<script type="module">\n${content}\n</script>`)
    .join("\n");
  return entrypoint.replace("</head>", `${css}</head>`).replace("</body>", `${js}</body>`);
}

export function formatInteractiveArtifactError(error: unknown): string {
  return toErrorMessage(error);
}

let globalRuntime: InteractiveArtifactBridgeRuntime | null = null;

export function getInteractiveArtifactBridgeRuntime(input: RuntimeInput) {
  globalRuntime ??= new InteractiveArtifactBridgeRuntime(input);
  return globalRuntime;
}

export function readInteractiveArtifactBridgeRuntimeForRoutes() {
  return globalRuntime;
}
