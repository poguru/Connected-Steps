/**
 * Two fixes: company ID photos are shrunk in the browser before upload, so large phone photos fit the host's request
 * limit; and a journey that reaches the confirmed stage is marked completed.
 */

import { fitsWithoutChange, encodeWithinTarget, prepareCompanyIdFile, TARGET_BYTES } from "@/lib/it-run-company-id-upload";

describe("company ID upload preparation", () => {
  it("a file under the target is sent unchanged", () => {
    expect(fitsWithoutChange({ size: 1024 })).toBe(true);
    expect(fitsWithoutChange({ size: TARGET_BYTES + 1 })).toBe(false);
  });

  it("a large PDF is refused with a clear message, since it can't be shrunk", async () => {
    const big = new File([new Uint8Array(TARGET_BYTES + 10)], "id.pdf", { type: "application/pdf" });
    const result = await prepareCompanyIdFile(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/PDF is too large/);
  });

  it("a small file is returned as it is", async () => {
    const small = new File(["x"], "id.jpg", { type: "image/jpeg" });
    const result = await prepareCompanyIdFile(small);
    expect(result).toEqual({ ok: true, file: small });
  });

  it("picks the first quality that fits, and gives up when none does", async () => {
    const sizes: number[] = [];
    const encode = async (_w: number, _h: number, q: number) => {
      const size = q > 0.7 ? TARGET_BYTES + 1 : 1000;
      sizes.push(size);
      return new Blob([new Uint8Array(size)]);
    };
    const blob = await encodeWithinTarget(4000, 3000, encode);
    expect(blob?.size).toBe(1000);
    const never = await encodeWithinTarget(4000, 3000, async () => new Blob([new Uint8Array(TARGET_BYTES + 1)]));
    expect(never).toBeNull();
  });

  it("scales the longest side down to the limit and keeps the aspect ratio", async () => {
    let seen: [number, number] = [0, 0];
    await encodeWithinTarget(4400, 2200, async (w, h) => {
      seen = [w, h];
      return new Blob([new Uint8Array(10)]);
    });
    expect(seen).toEqual([2200, 1100]);
  });
});

jest.mock("@/lib/supabase-server", () => {
  const mockCalls: Array<{ table: string; op: string; payload?: Record<string, unknown>; filters: Array<[string, unknown]> }> = [];
  (globalThis as { __journeyCalls?: typeof mockCalls }).__journeyCalls = mockCalls;
  const make = (table: string) => {
    const call = { table, op: "select", filters: [] as Array<[string, unknown]>, payload: undefined as Record<string, unknown> | undefined };
    const run = () => { mockCalls.push({ ...call, filters: [...call.filters] }); return { data: { id: "j1" }, error: null }; };
    const b: Record<string, unknown> = {};
    for (const m of ["select", "is"]) b[m] = () => b;
    b.upsert = (p: Record<string, unknown>) => { call.op = "upsert"; call.payload = p; return b; };
    b.insert = (p: Record<string, unknown>) => { call.op = "insert"; call.payload = p; mockCalls.push({ ...call, filters: [] }); return Promise.resolve({ error: null }); };
    b.update = (p: Record<string, unknown>) => { call.op = "update"; call.payload = p; return b; };
    b.eq = (k: string, v: unknown) => { call.filters.push([k, v]); return b; };
    b.single = () => { call.op = call.op === "upsert" ? "upsert" : call.op; return Promise.resolve(run()); };
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej);
    return b;
  };
  return { getSupabaseServer: () => ({ from: (t: string) => make(t) }) };
});

import { recordJourneyEvent } from "@/lib/it-run-monitoring";

describe("a confirmed registration completes its journey", () => {
  const KEY = "aB3_-xY9kLmN0pQrStUv";
  type Call = { table: string; op: string; payload?: Record<string, unknown>; filters: Array<[string, unknown]> };
  const calls = () => (globalThis as { __journeyCalls?: Call[] }).__journeyCalls ?? [];
  beforeEach(() => { calls().length = 0; });

  it("sets completed_at on the journey when the stage is confirmed", async () => {
    await recordJourneyEvent({ journeyKey: KEY, eventId: "e1", eventType: "stage_reached", stage: "confirmed" });
    const completion = calls().find(c => c.table === "registration_journeys" && c.op === "update");
    expect(completion).toBeDefined();
    expect(completion!.payload).toHaveProperty("completed_at");
    expect(completion!.filters).toEqual([["id", "j1"]]);
  });

  it("only sets it once: the update is limited to journeys that have no completion time yet", async () => {
    await recordJourneyEvent({ journeyKey: KEY, eventId: "e1", eventType: "stage_reached", stage: "confirmed" });
    expect(calls().some(c => c.op === "update" && c.table === "registration_journeys")).toBe(true);
    // The guard is the IS NULL check on completed_at; the source states it so it can't be removed by accident
    const fs = await import("fs");
    const path = await import("path");
    const source = fs.readFileSync(path.resolve(__dirname, "../../lib/it-run-monitoring.ts"), "utf8");
    expect(source).toMatch(/\.update\(\{ completed_at: nowIso \}\)[\s\S]*?\.is\("completed_at", null\)/);
  });

  it("other stages do not complete the journey", async () => {
    await recordJourneyEvent({ journeyKey: KEY, eventId: "e1", eventType: "stage_reached", stage: "payment_initiated" });
    expect(calls().some(c => c.op === "update" && c.table === "registration_journeys")).toBe(false);
  });
});
