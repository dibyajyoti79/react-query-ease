import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../createApiClient";
import { createMockAdapter, header } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const parse = (data: unknown) =>
  typeof data === "string" ? JSON.parse(data) : data;

const setup = () => {
  const { adapter, calls } = createMockAdapter(() => ({ data: "ok" }));
  return { api: createApiClient({ adapter }), calls };
};

describe("request helpers", () => {
  it("takes the body as the second argument, with no config needed", async () => {
    const { api, calls } = setup();

    await expect(api.post("/todos", { title: "x" })).resolves.toBe("ok");
    await api.put("/todos/1", { title: "y" });
    await api.patch("/todos/1", { data: "a field named data" });

    expect(calls.map((call) => call.method)).toEqual(["post", "put", "patch"]);
    expect(parse(calls[0].data)).toEqual({ title: "x" });
    expect(parse(calls[1].data)).toEqual({ title: "y" });
    expect(parse(calls[2].data)).toEqual({ data: "a field named data" });
  });

  it("sends no body when only the url is passed", async () => {
    const { api, calls } = setup();

    await api.post("/logout");

    expect(calls[0].data).toBeUndefined();
  });

  it("accepts the Axios (url, data, config) form", async () => {
    const { api, calls } = setup();

    await api.post("/todos", { title: "x" }, { headers: { "X-A": "1" } });

    expect(parse(calls[0].data)).toEqual({ title: "x" });
    expect(header(calls[0], "X-A")).toBe("1");
  });

  it("lets the data argument win over config.data, like Axios", async () => {
    const { api, calls } = setup();

    await api.patch("/todos/1", { done: true }, { data: { done: false } });

    expect(calls[0].method).toBe("patch");
    expect(parse(calls[0].data)).toEqual({ done: true });
  });

  it("passes skipAuth and other config through the Axios form", async () => {
    const { api, calls } = setup();

    await api.post("/refresh", {}, { skipAuth: true, timeout: 50 });

    expect(calls[0].skipAuth).toBe(true);
    expect(calls[0].timeout).toBe(50);
  });

  it("keeps get and delete as (url, config)", async () => {
    const { api, calls } = setup();

    await api.get("/todos", { params: { page: 2 } });
    await api.delete("/todos", { data: { ids: [1] } });

    expect(calls[0].params).toEqual({ page: 2 });
    expect(parse(calls[1].data)).toEqual({ ids: [1] });
  });
});
