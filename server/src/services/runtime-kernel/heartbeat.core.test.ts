import { describe, expect, it } from "vitest";
import { createRunTranscript } from "./heartbeat.core.js";

describe("heartbeat transcript capture", () => {
  it("keeps partial lines separate when a fallback replaces the stdout parser", () => {
    const transcript = createRunTranscript((line, ts) => [{ kind: "assistant", ts, text: `first:${line}` }]);
    transcript.append("stdout", "ready\r\npar");
    transcript.append("stderr", "warn");
    transcript.setParser((line, ts) => [{ kind: "assistant", ts, text: `next:${line}` }]);
    transcript.append("stderr", "ing\nlast error");
    transcript.append("stdout", "tial\nlast output");

    expect(transcript.flush()).toMatchObject([
      { kind: "assistant", text: "first:ready" },
      { kind: "stderr", text: "warning" },
      { kind: "assistant", text: "next:partial" },
      { kind: "assistant", text: "next:last output" },
      { kind: "stderr", text: "last error" },
    ]);
    expect(transcript.flush()).toHaveLength(5);
  });

  it("preserves raw stdout when a parser declines a line", () => {
    const transcript = createRunTranscript(() => []);
    transcript.append("stdout", "\n \nraw line\r");
    transcript.append("stdout", "\n");
    expect(transcript.entries).toMatchObject([{ kind: "stdout", text: "raw line" }]);
  });
});
