import { buildConfigEnv, parseCommaArgs, parseJsonObject } from "@rudderhq/agent-runtime-utils/config-inputs";
import { describe, expect, it } from "vitest";

describe("runtime configuration inputs", () => {
  it("keeps valid bindings ahead of legacy values and falls back for invalid bindings", () => {
    const env = buildConfigEnv({
      envBindings: {
        TOKEN: { type: "secret_ref", secretId: "ref", version: "latest" },
        PIN: { type: "secret_ref", secretId: "ref", version: 2 },
        EMPTY: "",
        BAD: { type: "plain", value: false },
        "invalid-key": "ignored",
      },
      envVars: "# comment\r\nTOKEN=old\r\nEMPTY=old\r\nBAD=one\n BAD = two=3 \n9bad=x",
    });
    expect(env).toEqual({
      TOKEN: { type: "secret_ref", secretId: "ref", version: "latest" },
      PIN: { type: "secret_ref", secretId: "ref", version: 2 },
      EMPTY: { type: "plain", value: "" },
      BAD: { type: "plain", value: " two=3" },
    });
  });

  it("trims arguments and only accepts JSON objects", () => {
    expect(parseCommaArgs(" a, ,b,, a ")).toEqual(["a", "b", "a"]);
    expect(parseJsonObject(' {"enabled":false} ')).toEqual({ enabled: false });
    for (const value of ["", "{", "[]", "null", "true"]) expect(parseJsonObject(value)).toBeNull();
  });
});
