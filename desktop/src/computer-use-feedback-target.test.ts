import { describe, expect, it } from "vitest";
import { readComputerUseFeedbackObservation, resolveComputerUseFeedback } from "./computer-runtime.js";

const target = {
  pid: 42,
  window_id: 7,
  bounds: { x: -300, y: 40, width: 200, height: 120 },
  z_index: 10,
};
const rawObservation = {
  screenshot_width: 400,
  screenshot_height: 240,
  screenshot_frame_valid: true,
  window_bounds: target.bounds,
};
const observation = readComputerUseFeedbackObservation(rawObservation);
const resolve = (
  windows: Array<Record<string, unknown>>,
  args: Record<string, unknown> = { x: 60, y: 50 },
  observed = observation,
) => resolveComputerUseFeedback({
  windows: { windows },
  observation: observed,
  pid: target.pid,
  windowId: target.window_id,
  args,
});

describe("Computer Use feedback target", () => {
  it("places screenshot coordinates in the matched window and keeps AX clicks window-level", () => {
    expect(observation).toEqual({ windowBounds: target.bounds, screenshotWidth: 400, screenshotHeight: 240 });
    expect(resolve([target])).toEqual({ windowId: target.window_id, bounds: target.bounds, cursor: { x: 30, y: 25 } });
    expect(resolve([target], { elementIndex: 0 })).toEqual({ windowId: target.window_id, bounds: target.bounds, cursor: null });
  });

  it("uses the exact visible target without treating another window as the target", () => {
    expect(resolve([{ ...target, pid: 88 }])).toBeNull();
    expect(resolve([{ ...target, window_id: 8 }])).toBeNull();
    expect(resolve([{ ...target, is_on_screen: false }])).toBeNull();
    expect(resolve([{ ...target, on_current_space: false }])).toBeNull();
  });

  it("keeps the border when the point cannot be located in the current window", () => {
    const invalid = readComputerUseFeedbackObservation({ ...rawObservation, screenshot_frame_valid: false });
    const expected = { windowId: target.window_id, bounds: target.bounds, cursor: null };
    expect(resolve([target], { x: 60, y: 50 }, invalid)).toEqual(expected);
    expect(resolve([target], { x: 60, y: 240 })).toEqual(expected);
    const moved = { ...target, bounds: { ...target.bounds, x: -290 } };
    expect(resolve([moved])).toEqual({ windowId: target.window_id, bounds: moved.bounds, cursor: null });
  });
});
