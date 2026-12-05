import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../createApiClient";
import { createAuthInterceptor } from "../interceptors/createAuthInterceptor";
import { createMockAdapter, header } from "./helpers";

afterEach(() => vi.restoreAllMocks());

/**
 * Returns a promise that resolves once `wait()` has been called `n` times, so
 * requests from different clients can be held until they all overlap.
 */
const barrier = (n: number) => {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return () => {
    arrived += 1;
    if (arrived >= n) open();
    return opened;
  };
};

/**
 * Server that accepts only `Bearer <valid()>`; other requests wait on `gate`.
 * `seen` records `url auth-header` as each request arrives (Axios reuses
 * config objects on retry, so the adapter's `calls` show later headers).
 */
const createServer = (valid: () => string, gate?: () => Promise<void>) => {
  const seen: string[] = [];
  const server = createMockAdapter(async (config) => {
    const auth = header(config, "Authorization");
    seen.push(`${config.url} ${auth}`);
    if (auth === `Bearer ${valid()}`) {
      return { data: "ok" };
    }
    await gate?.();
    return { status: 401 };
  });
  return { ...server, seen };
};

/** A client with its own token store and its own createAuthInterceptor call. */
const makeClient = () => {
  let token = "old";
  const { adapter } = createServer(() => "new", barrier(2));
  const refreshTokens = vi.fn(async () => ({ accessToken: "new" }));
  const api = createApiClient({
    adapter,
    configure: createAuthInterceptor({
      getAccessToken: () => token,
      refreshTokens,
      setTokens: (t) => {
        token = t.accessToken;
      },
    }),
  });
  return { api, refreshTokens };
};

describe("createAuthInterceptor shared across instances", () => {
  it("refreshes once when two instances get a 401 at the same time", async () => {
    let token = "old";
    const { adapter, seen } = createServer(() => "new", barrier(2));
    const refreshTokens = vi.fn(async () => ({ accessToken: "new" }));
    const interceptor = createAuthInterceptor({
      getAccessToken: () => token,
      refreshTokens,
      setTokens: (t) => {
        token = t.accessToken;
      },
    });
    const users = createApiClient({ adapter, configure: interceptor });
    const billing = createApiClient({ adapter, configure: interceptor });

    await expect(Promise.all([users.get("/me"), billing.get("/invoices")])).resolves.toEqual([
      "ok",
      "ok",
    ]);
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(4);
    expect(seen).toEqual(
      expect.arrayContaining([
        "/me Bearer old",
        "/invoices Bearer old",
        "/me Bearer new",
        "/invoices Bearer new",
      ])
    );
  });

  it("keeps separate locks for separate createAuthInterceptor calls", async () => {
    const a = makeClient();
    const b = makeClient();

    await Promise.all([a.api.get("/1"), a.api.get("/2"), b.api.get("/1"), b.api.get("/2")]);
    expect(a.refreshTokens).toHaveBeenCalledTimes(1);
    expect(b.refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("calls onRefreshFailure once and rejects every queued request when the refresh fails", async () => {
    const { adapter } = createServer(() => "never", barrier(2));
    const refreshTokens = vi.fn(async (): Promise<{ accessToken: string }> => {
      throw new Error("refresh failed");
    });
    const setTokens = vi.fn();
    const onRefreshSuccess = vi.fn();
    const onRefreshFailure = vi.fn();
    const interceptor = createAuthInterceptor({
      getAccessToken: () => "old",
      refreshTokens,
      setTokens,
      onRefreshSuccess,
      onRefreshFailure,
    });
    const users = createApiClient({ adapter, configure: interceptor });
    const billing = createApiClient({ adapter, configure: interceptor });

    const results = await Promise.allSettled([users.get("/me"), billing.get("/invoices")]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toHaveProperty("message", "refresh failed");
    }
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
    expect(setTokens).not.toHaveBeenCalled();
    expect(onRefreshSuccess).not.toHaveBeenCalled();
  });

  it("retries a late 401 from another instance without a second refresh", async () => {
    let token = "old";
    let refreshToken = "r1";
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));

    const { adapter } = createMockAdapter(async (config) => {
      // /slow was sent with the old token, but its 401 arrives late.
      if (config.url === "/slow" && header(config, "Authorization") === "Bearer old") {
        await slowGate;
      }
      return header(config, "Authorization") === `Bearer ${token}` && token !== "old"
        ? { data: "ok" }
        : { status: 401 };
    });
    // Rotating refresh tokens: each one is single-use.
    const refreshTokens = vi.fn(async (ctx: { refreshToken?: string | null }) => {
      if (ctx.refreshToken !== refreshToken) throw new Error("refresh token reused");
      refreshToken = `r${Number(refreshToken.slice(1)) + 1}`;
      return { accessToken: `new-${refreshToken}`, refreshToken };
    });
    const interceptor = createAuthInterceptor({
      getAccessToken: () => token,
      getRefreshToken: () => refreshToken,
      refreshTokens,
      setTokens: (t) => {
        token = t.accessToken;
      },
    });
    const users = createApiClient({ adapter, configure: interceptor });
    const billing = createApiClient({ adapter, configure: interceptor });

    const slow = users.get("/slow");
    await expect(billing.get("/fast")).resolves.toBe("ok");
    releaseSlow();
    await expect(slow).resolves.toBe("ok");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("still warns and ignores a second registration on the same instance", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let token = "old";
    const { adapter } = createServer(() => "new");
    const refreshTokens = vi.fn(async () => ({ accessToken: "new" }));
    const interceptor = createAuthInterceptor({
      getAccessToken: () => token,
      refreshTokens,
      setTokens: (t) => {
        token = t.accessToken;
      },
    });
    const api = createApiClient({
      adapter,
      configure: (instance) => {
        interceptor(instance);
        interceptor(instance);
      },
    });

    await expect(api.get("/me")).resolves.toBe("ok");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("more than once"));
  });
});
