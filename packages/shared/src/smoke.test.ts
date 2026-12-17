import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("@draftline/shared smoke", () => {
  it("runs the test runner and resolves the package entry", () => {
    expect(PACKAGE_NAME).toBe("@draftline/shared");
  });
});
