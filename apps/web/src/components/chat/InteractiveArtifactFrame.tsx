import type { EnvironmentId, InteractiveArtifact, ThreadId, TurnId } from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime";
import { useEffect, useMemo, useRef, useState } from "react";

import { readEnvironmentConnection } from "~/environments/runtime";

const ACTION_APP_RE = /<t3-action-app(?:\s+title="([^"]+)")?\s*>([\s\S]*?)<\/t3-action-app>/giu;

interface ActionAppPayload {
  readonly title: string;
  readonly files: Record<string, string>;
  readonly key: string;
}

export function stripInteractiveArtifactBlocks(text: string): string {
  return text.replace(ACTION_APP_RE, "").trim();
}

export function parseInteractiveArtifactBlocks(text: string): ActionAppPayload[] {
  const result: ActionAppPayload[] = [];
  for (const match of text.matchAll(ACTION_APP_RE)) {
    const title = match[1]?.trim() || "Action";
    const body = match[2]?.trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.files)) {
        continue;
      }
      const files: Record<string, string> = {};
      for (const [name, content] of Object.entries(parsed.files)) {
        if (typeof content === "string") {
          files[name] = content;
        }
      }
      if (Object.keys(files).length > 0) {
        result.push({ title, files, key: `${title}:${Object.keys(files).toSorted().join("|")}` });
      }
    } catch {
      continue;
    }
  }
  return result;
}

interface InteractiveArtifactFrameProps {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly turnId: TurnId | null | undefined;
  readonly payload: ActionAppPayload;
}

export function InteractiveArtifactFrame({
  environmentId,
  routeThreadKey,
  turnId,
  payload,
}: InteractiveArtifactFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [artifact, setArtifact] = useState<InteractiveArtifact | null>(null);
  const [srcDoc, setSrcDoc] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState(360);
  const threadId = useMemo(
    () => parseScopedThreadKey(routeThreadKey)?.threadId ?? null,
    [routeThreadKey],
  );

  useEffect(() => {
    let cancelled = false;
    const connection = readEnvironmentConnection(environmentId);
    if (!connection || !threadId) {
      setError("Interactive artifact bridge is unavailable.");
      return;
    }
    connection.client.orchestration
      .interactiveArtifactRegister({
        threadId: threadId as ThreadId,
        turnId: turnId ?? null,
        title: payload.title,
        files: payload.files,
      })
      .then((registered) => {
        if (cancelled) return;
        setArtifact(registered.artifact);
        setSrcDoc(injectBridge(registered.artifact.id, registered.html));
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, payload.files, payload.title, threadId, turnId]);

  useEffect(() => {
    if (!artifact) return;
    const connection = readEnvironmentConnection(environmentId);
    if (!connection) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as unknown;
      if (
        !isRecord(data) ||
        data.type !== "t3-action-app-call" ||
        data.artifactId !== artifact.id
      ) {
        return;
      }
      const requestId = typeof data.id === "string" ? data.id : "";
      const method = typeof data.method === "string" ? data.method : "";
      if (!requestId || !method) return;

      if (method === "artifact.setHeight" && typeof data.input === "number") {
        setHeight(Math.max(160, Math.min(1200, data.input)));
      }

      if (method === "process.stream") {
        connection.client.orchestration.interactiveArtifactProcessStream(
          { artifactId: artifact.id, input: data.input },
          (streamEvent) => {
            iframeRef.current?.contentWindow?.postMessage(
              { type: "t3-action-app-stream-event", id: requestId, event: streamEvent },
              "*",
            );
          },
        );
        iframeRef.current?.contentWindow?.postMessage(
          { type: "t3-action-app-call-result", id: requestId, result: { ok: true } },
          "*",
        );
        return;
      }

      connection.client.orchestration
        .interactiveArtifactCall({
          artifactId: artifact.id,
          method: method as never,
          input: data.input,
        })
        .then((result) => {
          iframeRef.current?.contentWindow?.postMessage(
            { type: "t3-action-app-call-result", id: requestId, result: result.result },
            "*",
          );
        })
        .catch((cause: unknown) => {
          iframeRef.current?.contentWindow?.postMessage(
            {
              type: "t3-action-app-call-result",
              id: requestId,
              error: cause instanceof Error ? cause.message : String(cause),
            },
            "*",
          );
        });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [artifact, environmentId]);

  if (error) {
    return <div className="mt-3 rounded-md border border-destructive/40 p-3 text-xs">{error}</div>;
  }

  return (
    <div className="mt-3 overflow-hidden rounded-lg border border-border bg-background">
      <div className="border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
        {artifact?.title ?? payload.title}
      </div>
      <iframe
        ref={iframeRef}
        title={artifact?.title ?? payload.title}
        sandbox="allow-scripts allow-forms"
        srcDoc={srcDoc}
        className="block w-full border-0 bg-white"
        style={{ height }}
      />
    </div>
  );
}

export function injectBridge(artifactId: string, html: string) {
  const bridge = `<script>
(() => {
  let nextId = 0;
  const pending = new Map();
  const streamHandlers = new Map();
  window.addEventListener("message", (event) => {
    const data = event.data || {};
    if (data.type === "t3-action-app-call-result") {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      data.error ? entry.reject(new Error(data.error)) : entry.resolve(data.result);
    }
    if (data.type === "t3-action-app-stream-event") {
      const handler = streamHandlers.get(data.id);
      if (handler) handler(data.event);
    }
  });
  const call = (method, input) => new Promise((resolve, reject) => {
    const id = String(++nextId);
    pending.set(id, { resolve, reject });
    window.parent.postMessage({ type: "t3-action-app-call", id, artifactId: "${artifactId}", method, input }, "*");
  });
  const normalizeProcessInput = (inputOrCommand, argsOrOptions, options) => {
    if (typeof inputOrCommand !== "string") return inputOrCommand;
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const opts =
      options && typeof options === "object"
        ? options
        : argsOrOptions && !Array.isArray(argsOrOptions) && typeof argsOrOptions === "object"
          ? argsOrOptions
          : {};
    return { ...opts, command: inputOrCommand, args };
  };
  const firstFunction = (...values) => values.find((value) => typeof value === "function");
  const run = (inputOrCommand, argsOrOptions, options) =>
    call("process.run", normalizeProcessInput(inputOrCommand, argsOrOptions, options));
  const stream = (inputOrCommand, argsOrOptions, options, maybeOnEvent) => {
    const input = normalizeProcessInput(inputOrCommand, argsOrOptions, options);
    const onEvent = firstFunction(argsOrOptions, options, maybeOnEvent);
    const id = String(++nextId);
    const queue = [];
    const waiters = [];
    let closed = false;
    let runId = null;
    const finish = () => {
      closed = true;
      streamHandlers.delete(id);
      while (waiters.length > 0) {
        waiters.shift()({ value: undefined, done: true });
      }
    };
    const push = (streamEvent) => {
      if (streamEvent && typeof streamEvent.runId === "string") {
        runId = streamEvent.runId;
      }
      if (typeof onEvent === "function") {
        onEvent(streamEvent);
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter({ value: streamEvent, done: false });
      } else {
        queue.push(streamEvent);
      }
      if (streamEvent && streamEvent.kind === "exit") {
        finish();
      }
    };
    streamHandlers.set(id, push);
    window.parent.postMessage({ type: "t3-action-app-call", id, artifactId: "${artifactId}", method: "process.stream", input }, "*");
    return {
      cancel: () => {
        finish();
        if (runId) call("process.cancel", { runId }).catch(() => {});
      },
      [Symbol.asyncIterator]() {
        return {
          next() {
            const value = queue.shift();
            if (value) return Promise.resolve({ value, done: false });
            if (closed) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => waiters.push(resolve));
          },
          return() {
            finish();
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  };
  window.t3ActionApp = {
    fs: {
      list: (input) => call("fs.list", input),
      stat: (input) => call("fs.stat", input),
      readText: (input) => call("fs.readText", input),
      writeText: (input) => call("fs.writeText", input),
      url: (input) => call("fs.url", input),
    },
    process: {
      run,
      stream,
      cancel: (runId) => call("process.cancel", { runId }),
    },
    state: {
      get: () => call("state.get", null),
      set: (nextState) => call("state.set", nextState),
      patch: (patch) => call("state.patch", patch),
    },
    artifact: {
      log: (entry) => call("artifact.log", entry),
      complete: (summary) => call("artifact.complete", summary),
      fail: (error) => call("artifact.fail", error),
      setHeight: (height) => call("artifact.setHeight", height),
    },
  };
})();
</script>`;
  return html.replace("<head>", `<head>${bridge}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
