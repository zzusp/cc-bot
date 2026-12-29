import assert from "node:assert/strict";
import test from "node:test";
import "../src/runtime.ts";

test("Linux SDK startup excludes reverse DNS from diagnostic reports", {skip:process.platform !== "linux"}, () => {
  assert.equal((process.report as typeof process.report & { excludeNetwork: boolean }).excludeNetwork, true);
  const report = process.report.getReport() as {header?: Record<string, unknown>};
  assert.ok(report.header);
  assert.equal(Object.hasOwn(report.header, "networkInterfaces"), false);
});
