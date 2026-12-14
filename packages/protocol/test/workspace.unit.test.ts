import { describe, expect, it } from "vitest";
import {
  canConfigureAgent,
  canManageCredentials,
  householdMention,
  isJanetPrimeName,
  newAgentLabel,
} from "../src/workspace.ts";

describe("Household", () => {
  it("distinguishes an unknown role, a regular member and a Household admin", () => {
    expect(canConfigureAgent("janet-prime", undefined)).toBe(false);
    expect(canConfigureAgent("janet-prime", { id: "elsewhere", role: "owner" })).toBe(false);

    for (const role of ["member", "admin", "owner"] as const) {
      const workspace = { id: "household", role };
      expect(canConfigureAgent("janet-prime", workspace)).toBe(role !== "member");
      expect(canManageCredentials(workspace)).toBe(role !== "member");
      expect(canManageCredentials({ id: "elsewhere", role })).toBe(true);
      expect(canConfigureAgent("other", workspace)).toBe(true);
    }
  });

  it("shows an explicit audience before creation and the right mention when named", () => {
    expect(newAgentLabel({ id: "personal:me", kind: "personal" }, true)).toBe("New private Janet");
    expect(newAgentLabel({ id: "household", kind: "team" }, true)).toBe("New shared Janet");
    expect(newAgentLabel({ id: "other", kind: "team" }, true)).toBeUndefined();
    expect(householdMention("janet-prime", undefined)).toBe("@Janet");
    expect(householdMention("one", { workspaceId: "household", name: "Pip" })).toBe("@Pip");
    expect(householdMention("one", { workspaceId: "household", name: null })).toBeUndefined();
    expect(householdMention("one", { workspaceId: "personal:me", name: "Pip" })).toBeUndefined();
    expect(isJanetPrimeName("JANET  Prime")).toBe(true);
    expect(isJanetPrimeName("JanetPrime")).toBe(true);
    expect(isJanetPrimeName("Janet Primetime")).toBe(false);
  });
});
