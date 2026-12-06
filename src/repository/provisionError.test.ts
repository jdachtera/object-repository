import { describe, expect, it, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.ts";

function failing() {
  const be = new InMemoryBackend() as InMemoryBackend & { registerModel: () => Promise<void> };
  be.registerModel = () => Promise.reject(new Error("index boom"));
  return be;
}

describe("provisioning failures", () => {
  it("reports via onProvisionError and rejects ready()", async () => {
    const onProvisionError = vi.fn();
    const m = new RepositoryManager({ backend: failing(), onProvisionError });
    m.define({ name: "T", properties: {} });
    await expect(m.ready()).rejects.toThrow("index boom");
    expect(onProvisionError).toHaveBeenCalledWith("T", expect.any(Error));
  });

  it("logs by default instead of swallowing", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = new RepositoryManager({ backend: failing() });
    m.define({ name: "T", properties: {} });
    await expect(m.ready()).rejects.toThrow();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
