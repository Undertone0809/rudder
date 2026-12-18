import { describe, expect, it } from "vitest";
import { asNumber, asRecord, asString, errorText, safeJsonParse, stringifyUnknown } from "./transcript-values.js";

describe("transcript values", () => {
  it("keeps valid non-object JSON distinct from records and malformed lines", () => {
    expect(safeJsonParse("false")).toBe(false);
    expect(safeJsonParse("[1]")).toEqual([1]);
    expect(safeJsonParse("{")).toBeNull();
    expect(asRecord([])).toBeNull();
    expect(asRecord(null)).toBeNull();
    expect(asRecord({ value: 0 })).toEqual({ value: 0 });
  });

  it("preserves empty strings and zero while declining coercion and non-finite values", () => {
    expect(asString("", "fallback")).toBe("");
    expect(asString(0, "fallback")).toBe("fallback");
    expect(asNumber(0, 1)).toBe(0);
    for (const value of ["1", NaN, Infinity, -Infinity]) expect(asNumber(value, -1)).toBe(-1);
  });

  it("prefers message, then error, then code and handles unserializable payloads", () => {
    expect(errorText({ message: "m", error: "e", code: "c" })).toBe("m");
    expect(errorText({ message: "", error: "e", code: "c" })).toBe("e");
    expect(errorText({ error: 1, code: "c" })).toBe("c");
    expect(errorText({ value: 2n })).toBe("");
    expect(stringifyUnknown(2n)).toBe("2");
    expect(stringifyUnknown({ name: "x" })).toBe('{\n  "name": "x"\n}');
  });
});
