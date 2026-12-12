import type { ComputerUseBrokerCommand } from "@rudderhq/shared";
import { describe, expect, it, vi } from "vitest";
import type { ComputerDriver } from "./computer-driver.js";
import { createComputerRuntime } from "./computer-runtime.js";

const verificationTarget = { pid: 42, windowId: 7, labelContains: "Status" };
const identity = { orgId: "org-1", agentId: "agent-1", runId: "run-1" };
const command = (action: ComputerUseBrokerCommand["action"], args: Record<string, unknown> = {}, runId = "run-1") => ({
  identity: { ...identity, runId },
  action,
  args,
});

function createDriver(): ComputerDriver {
  return {
    generation: "driver-generation-1",
    version: "0.19.2",
    startSession: vi.fn(async () => undefined),
    endSession: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
    callTool: vi.fn(async (name) => {
      if (name === "list_apps") return { text: "apps", structured: { apps: [{ name: "TextEdit", pid: 42, running: true }] }, images: [] };
      if (name === "list_windows") return { text: "windows", structured: { windows: [{ window_id: 7, z_index: 2 }] }, images: [] };
      if (name === "get_window_state") return {
        text: "state",
        structured: { snapshot_id: "snapshot-1", elements: [{ index: 3, role: "button" }] },
        images: [{ mimeType: "image/png", base64: "image-data" }],
      };
      return { text: "action", structured: { effect: "confirmed" }, images: [] };
    }),
  };
}

describe("Computer runtime", () => {
  it("enforces observe-action-observe and binds observations to one Run", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    const observed = await runtime.execute(command("get_app_state", { app: "TextEdit" })) as { observationId: string };

    await expect(runtime.execute(command("click", {
      observationId: observed.observationId,
      elementIndex: 3,
    }))).resolves.toMatchObject({ effect: "confirmed", pid: 42, windowId: 7 });
    expect(driver.callTool).toHaveBeenLastCalledWith("click", expect.objectContaining({
      session: "run-1",
      pid: 42,
      window_id: 7,
      snapshot_id: "snapshot-1",
      element_index: 3,
    }), undefined);

    await expect(runtime.execute(command("click", {
      observationId: observed.observationId,
      elementIndex: 3,
    }))).rejects.toMatchObject({ code: "computer_stale_observation" });

    await expect(runtime.execute(command("click", {
      observationId: observed.observationId,
      elementIndex: 3,
    }, "run-2"))).rejects.toMatchObject({ code: "computer_stale_observation" });
  });

  it("delegates a bounded exact-window verification and returns only allowlisted facts", async () => {
    const driver = createDriver();
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "unfiltered driver text",
      structured: {
        status: "unknown",
        stable: false,
        elapsed_ms: 6,
        samples: 1,
        predicates: [{ index: 0, status: "unknown", unknown_reason: "multi_match", observed_json: "private matched value" }],
        observationId: "driver-must-not-issue-observations",
      },
      images: [{ mimeType: "image/png", base64: "private image" }],
      action: { effect: "confirmed" },
    });
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    const signal = new AbortController().signal;

    await expect(runtime.execute({
      ...command("verify_state", { ...verificationTarget, role: "static_text", valueEquals: "", timeoutMs: 0 }),
      signal,
    })).resolves.toEqual({ status: "unknown", stable: false, elapsedMs: 6, samples: 1, unknownReason: "multi_match" });
    expect(driver.startSession).toHaveBeenCalledWith("run-1", signal);
    expect(driver.callTool).toHaveBeenCalledExactlyOnceWith("verify_state", {
      session: "run-1",
      pid: 42,
      window_id: 7,
      expect: [{ element: { selector: { label_contains: "Status", role: "static_text" }, exists: true, value_equals: "" } }],
      timeout_ms: 0,
      include_screenshot: false,
    }, signal);
  });

  it("keeps consumed observations stale and leaves fresh observations available across verification", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    const observed = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };
    const click = command("click", { observationId: observed.observationId, elementIndex: 3 });
    await runtime.execute(click);

    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "",
      structured: {
        status: "satisfied", stable: true, elapsed_ms: 80, samples: 2,
        predicates: [{ index: 0, status: "satisfied", unknown_reason: null, observed_json: null }],
      },
      images: [],
    });
    await expect(runtime.execute(command("verify_state", verificationTarget)))
      .resolves.toEqual({ status: "satisfied", stable: true, elapsedMs: 80, samples: 2 });
    expect(driver.callTool).toHaveBeenLastCalledWith("verify_state", {
      session: "run-1", pid: 42, window_id: 7, include_screenshot: false,
      expect: [{ element: { selector: { label_contains: "Status" }, exists: true } }],
    }, undefined);
    await expect(runtime.execute(click)).rejects.toMatchObject({ code: "computer_stale_observation" });

    const fresh = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "",
      structured: {
        status: "unsatisfied", stable: false, elapsed_ms: 8, samples: 1,
        predicates: [{ index: 0, status: "unsatisfied", unknown_reason: null, observed_json: null }],
      },
      images: [],
    });
    await expect(runtime.execute(command("verify_state", { ...verificationTarget, timeoutMs: 0 })))
      .resolves.toEqual({ status: "unsatisfied", stable: false, elapsedMs: 8, samples: 1 });
    await expect(runtime.execute(command("click", { observationId: fresh.observationId, elementIndex: 3 })))
      .resolves.toMatchObject({ effect: "confirmed" });
  });

  it("rejects an invalid native verification result", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });

    await expect(runtime.execute(command("verify_state", verificationTarget)))
      .rejects.toMatchObject({ code: "computer_driver_error" });
  });

  it("resolves list_windows from an exact app name", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });

    await expect(runtime.execute(command("list_windows", { app: "TextEdit" })))
      .resolves.toMatchObject({ windows: [{ window_id: 7 }] });
    expect(driver.callTool).toHaveBeenLastCalledWith("list_windows", {
      pid: 42,
    }, undefined);
  });

  it("forwards explicit coordinates without the driver's element snapshot ID", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    const observed = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };

    await runtime.execute(command("click", { observationId: observed.observationId, x: 60, y: 50 }));
    expect(driver.callTool).toHaveBeenLastCalledWith("click", {
      session: "run-1", pid: 42, window_id: 7, x: 60, y: 50,
    }, undefined);
  });

  it("shows click feedback from the active run's observation and hides it on Stop", async () => {
    const driver = createDriver();
    const feedback = { windowId: () => undefined, show: vi.fn(async () => {}), hide: vi.fn(), close: vi.fn() };
    const runtime = createComputerRuntime({ createDriver: async () => driver, feedback });
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "state",
      structured: { snapshot_id: "snapshot-1", elements: [
        { role: "AXWindow", frame: { x: 100, y: 150, w: 400, h: 250 } },
        { element_index: 3, frame: { x: 180, y: 210, w: 60, h: 30 } },
      ] },
      images: [],
    });
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "action", structured: { effect: "confirmed", route: "accessibility", delivery: { mode: "background" } }, images: [],
    });
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "windows", images: [], structured: { windows: [
        { pid: 42, window_id: 7, z_index: 1, bounds: { x: 100, y: 150, width: 400, height: 250 } },
      ] },
    });

    const observed = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };
    expect(feedback.show).not.toHaveBeenCalled();
    await expect(runtime.execute(command("click", { observationId: observed.observationId, elementIndex: 3 })))
      .resolves.toMatchObject({ effect: "confirmed" });
    await vi.waitFor(() => expect(feedback.show).toHaveBeenCalledWith("run-1", {
      windowId: 7,
      bounds: { x: 100, y: 150, width: 400, height: 250 },
      cursor: null,
    }, expect.any(Function)));
    await runtime.execute(command("stop"));
    expect(feedback.hide).toHaveBeenCalledWith("run-1");
  });

  it("launches an installed app through the Driver and preserves the returned target", async () => {
    const driver = createDriver();
    vi.mocked(driver.callTool).mockResolvedValueOnce({
      text: "launched",
      structured: { pid: 73, bundle_id: "com.apple.calculator", windows: [{ window_id: 91 }] },
      images: [],
    });
    const runtime = createComputerRuntime({ createDriver: async () => driver });

    await expect(runtime.execute(command("launch_app", { bundleId: "com.apple.calculator" })))
      .resolves.toMatchObject({ pid: 73, windows: [{ window_id: 91 }] });
    expect(driver.callTool).toHaveBeenLastCalledWith("launch_app", {
      bundle_id: "com.apple.calculator",
    }, undefined);
  });

  it("maps modified key presses to the Driver hotkey contract", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    const observed = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };

    await runtime.execute(command("press_key", {
      observationId: observed.observationId,
      key: "space",
      modifiers: ["cmd"],
      deliveryMode: "foreground",
    }));

    expect(driver.callTool).toHaveBeenLastCalledWith("hotkey", {
      session: "run-1",
      pid: 42,
      window_id: 7,
      delivery_mode: "foreground",
      keys: ["cmd", "space"],
    }, undefined);
  });

  it("rejects expired observations and Stop invalidates the Run session", async () => {
    let now = 1_000;
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver, now: () => now });
    const first = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };
    now += 120_001;
    await expect(runtime.execute(command("click", { observationId: first.observationId, x: 1, y: 2 })))
      .rejects.toMatchObject({ code: "computer_stale_observation" });

    const second = await runtime.execute(command("get_app_state", { pid: 42, windowId: 7 })) as { observationId: string };
    await expect(runtime.execute(command("stop"))).resolves.toEqual({ stopped: true });
    expect(driver.endSession).toHaveBeenCalledWith("run-1");
    await expect(runtime.execute(command("click", { observationId: second.observationId, x: 1, y: 2 })))
      .rejects.toMatchObject({ code: "computer_stale_observation" });
  });

  it("reaps Driver sessions when their owning Run is no longer active", async () => {
    const driver = createDriver();
    const runtime = createComputerRuntime({ createDriver: async () => driver });
    await runtime.execute(command("list_apps"));

    await runtime.reapInactiveRuns(async (runIdentity) => runIdentity.runId !== "run-1");

    expect(driver.endSession).toHaveBeenCalledWith("run-1");
  });
});
