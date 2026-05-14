import { describe, expect, it } from "vitest";

import {
  injectBridge,
  parseInteractiveArtifactBlocks,
  stripInteractiveArtifactBlocks,
} from "./InteractiveArtifactFrame";

describe("interactive artifact timeline parsing", () => {
  it("extracts action app blocks and leaves normal markdown renderable", () => {
    const text = `Here is a tool.

<t3-action-app title="Inspector">
{
  "schemaVersion": 1,
  "files": {
    "manifest.json": "{}",
    "index.html": "<html></html>"
  }
}
</t3-action-app>`;

    const artifacts = parseInteractiveArtifactBlocks(text);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.title).toBe("Inspector");
    expect(stripInteractiveArtifactBlocks(text)).toBe("Here is a tool.");
  });

  it("injects a stream bridge that is async iterable", () => {
    const html = injectBridge(
      "artifact-1",
      "<!doctype html><html><head></head><body></body></html>",
    );

    expect(html).toContain("[Symbol.asyncIterator]");
    expect(html).toContain("process.stream");
  });

  it("normalizes shorthand process calls in the injected bridge", () => {
    const html = injectBridge(
      "artifact-1",
      "<!doctype html><html><head></head><body></body></html>",
    );

    expect(html).toContain("normalizeProcessInput");
    expect(html).toContain("command: inputOrCommand");
    expect(html).toContain("args");
    expect(html).toContain("const run =");
  });
});
