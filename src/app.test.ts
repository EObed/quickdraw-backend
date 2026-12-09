import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "./app.js";
import { nextIp } from "./test/helpers.js";

// A first check that the test setup works: the app runs and the test database is seeded.
describe("app", () => {
  it("GET /api/health returns 200", async () => {
    const res = await request(app).get("/api/health").set("X-Forwarded-For", nextIp());
    expect(res.status).toBe(200);
  });

  it("GET /api/categories lists seeded categories without any answers", async () => {
    const res = await request(app).get("/api/categories").set("X-Forwarded-For", nextIp());
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.categories.length).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toContain("isCorrect");
  });

  it("an unknown URL returns 404 notFound", async () => {
    const res = await request(app).get("/api/nope").set("X-Forwarded-For", nextIp());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, code: "notFound", message: "Not found" });
  });
});
