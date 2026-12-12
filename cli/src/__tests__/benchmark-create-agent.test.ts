import { describe, expect, it } from "vitest";
import { createProgram } from "../program.js";

describe("benchmark create-agent CLI compatibility", () => {
  it("keeps the command advertised and reports the source checkout requirement", async () => {
    const program = createProgram();
    program.exitOverride();
    const benchmark = program.commands.find((command) => command.name() === "benchmark");
    expect(benchmark?.helpInformation()).toContain("create-agent");

    await expect(program.parseAsync(["benchmark", "create-agent"], { from: "user" }))
      .rejects.toThrow("Benchmark commands require a Rudder source checkout because they use development-only evaluation dependencies.");
  });
});
