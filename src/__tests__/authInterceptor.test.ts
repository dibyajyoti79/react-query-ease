import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../createApiClient";
import { createAuthInterceptor } from "../interceptors/createAuthInterceptor";
import { createMockAdapter, header } from "./helpers";

afterEach(() => vi.restoreAllMocks());

/** Server that accepts only `Bearer <valid>` and answers /refresh. */
const createServer = (valid: () => string) =>
  createMockAdapter((config) => {
    if (config.url === "/refresh") return { data: { accessToken: "new" } };
    return header(config, "Authorization") === `Bearer ${valid()}`
      ? { data: "ok" }
      : { status: 401 };
  });

describe("createAuthInterceptor", () => {
  it("attaches the access token", async () => {
    const { adapter, calls } = createServer(() => "a");
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => "a",
        refreshTokens: async () => ({ accessToken: "a" }),
      }),
    });

    await expect(api.get("/me")).resolves.toBe("ok");
    expect(header(calls[0], "Authorization")).toBe("Bearer a");
  });

  it("refreshes once for concurrent 401s and retries every request", async () => {
    let token = "old";
    const { adapter } = createServer(() => "new");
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

    const results = await Promise.all([api.get("/a"), api.get("/b"), api.get("/c")]);
    expect(results).toEqual(["ok", "ok", "ok"]);
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("does not refresh again for a stale 401 that lands after a refresh finished", async () => {
    let token = "old";
    let refreshToken = "r1";
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));

    const { adapter } = createMockAdapter(async (config) => {
      // /slow was sent with the old token but its 401 arrives late.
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
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => token,
        getRefreshToken: () => refreshToken,
        refreshTokens,
        setTokens: (t) => {
          token = t.accessToken;
        },
      }),
    });

    const slow = api.get("/slow");
    await expect(api.get("/fast")).resolves.toBe("ok");
    releaseSlow();
    await expect(slow).resolves.toBe("ok");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("calls onRefreshFailure and rejects when the refresh fails", async () => {
    const { adapter } = createServer(() => "never");
    const onRefreshFailure = vi.fn();
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => "old",
        refreshTokens: async () => {
          throw new Error("refresh failed");
        },
        onRefreshFailure,
      }),
    });

    await expect(api.get("/me")).rejects.toThrow("refresh failed");
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  });

  it("does not deadlock when the refresh call uses the same client with skipAuth", async () => {
    let token = "old";
    const { adapter, calls } = createServer(() => "new");
    // eslint-disable-next-line prefer-const
    let api: ReturnType<typeof createApiClient>;
    api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => token,
        refreshTokens: () =>
          api.post<{ accessToken: string }>("/refresh", {}, { skipAuth: true }),
        setTokens: (t) => {
          token = t.accessToken;
        },
      }),
    });

    await expect(api.get("/me")).resolves.toBe("ok");
    const refreshCall = calls.find((c) => c.url === "/refresh")!;
    expect(header(refreshCall, "Authorization")).toBeUndefined();
  });

  it("times out a refresh that never finishes instead of hanging", async () => {
    const { adapter } = createServer(() => "never");
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => "old",
        refreshTokens: () => new Promise<{ accessToken: string }>(() => {}),
        refreshTimeoutMs: 20,
      }),
    });

    await expect(api.get("/me")).rejects.toThrow(/timed out after 20ms/);
  });

  it("stores the tokens of a refresh that succeeds after timing out", async () => {
    let token = "old";
    let refreshToken = "r1";
    let finishRefresh!: () => void;
    const refreshDone = new Promise<void>((r) => (finishRefresh = r));
    const { adapter } = createServer(() => "new");
    // Rotating refresh tokens: the server has already replaced r1 when this
    // slow refresh finishes, so dropping the result would strand the client.
    const refreshTokens = vi.fn(async () => {
      await refreshDone;
      return { accessToken: "new", refreshToken: "r2" };
    });
    const onRefreshSuccess = vi.fn();
    const onRefreshFailure = vi.fn();
    const setTokens = vi.fn((t: { accessToken: string; refreshToken?: string | null }) => {
      token = t.accessToken;
      refreshToken = t.refreshToken!;
    });
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => token,
        getRefreshToken: () => refreshToken,
        refreshTokens,
        setTokens,
        onRefreshSuccess,
        onRefreshFailure,
        refreshTimeoutMs: 20,
      }),
    });

    await expect(api.get("/me")).rejects.toThrow(/timed out after 20ms/);
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);

    finishRefresh();
    await vi.waitFor(() => expect(setTokens).toHaveBeenCalledTimes(1));
    expect(refreshToken).toBe("r2");
    expect(onRefreshSuccess).not.toHaveBeenCalled();

    // The next request uses the late tokens; no second refresh.
    await expect(api.get("/me")).resolves.toBe("ok");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("drops a late refresh result if the tokens were cleared after the timeout", async () => {
    let token: string | null = "old";
    let finishRefresh!: () => void;
    const refreshDone = new Promise<void>((r) => (finishRefresh = r));
    const { adapter } = createServer(() => "new");
    let lateRefreshSettled!: () => void;
    const lateSettled = new Promise<void>((r) => (lateRefreshSettled = r));
    const refreshTokens = vi.fn(async () => {
      await refreshDone;
      setTimeout(lateRefreshSettled, 0);
      return { accessToken: "new" };
    });
    const setTokens = vi.fn();
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        getAccessToken: () => token,
        refreshTokens,
        setTokens,
        // The app logs out when the refresh fails.
        onRefreshFailure: () => {
          token = null;
        },
        refreshTimeoutMs: 20,
      }),
    });

    await expect(api.get("/me")).rejects.toThrow(/timed out after 20ms/);
    finishRefresh();
    await lateSettled;
    await new Promise((r) => setTimeout(r, 0));
    expect(setTokens).not.toHaveBeenCalled();
    expect(token).toBeNull();
  });

  it("warns and ignores a second registration on the same instance", async () => {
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

  describe("without refreshTokens", () => {
    it("calls onUnauthorized once for concurrent 401s and does not retry", async () => {
      const { adapter, calls } = createMockAdapter(() => ({ status: 401 }));
      const onUnauthorized = vi.fn();
      const api = createApiClient({
        adapter,
        configure: createAuthInterceptor({
          getAccessToken: () => "a",
          onUnauthorized,
        }),
      });

      const results = await Promise.allSettled([api.get("/a"), api.get("/b")]);

      expect(results).toMatchObject([
        { status: "rejected", reason: { response: { status: 401 }, config: { url: "/a" } } },
        { status: "rejected", reason: { response: { status: 401 }, config: { url: "/b" } } },
      ]);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(2);
    });

    it("ignores a 401 on a skipAuth request", async () => {
      const { adapter } = createMockAdapter(() => ({ status: 401 }));
      const onUnauthorized = vi.fn();
      const api = createApiClient({
        adapter,
        configure: createAuthInterceptor({
          getAccessToken: () => "a",
          onUnauthorized,
        }),
      });

      await expect(api.get("/login", { skipAuth: true })).rejects.toMatchObject({
        response: { status: 401 },
      });
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("only calls onUnauthorized when isUnauthorized matches", async () => {
      const { adapter } = createMockAdapter((config) => ({
        status: 401,
        data: { code: config.url?.startsWith("/expired") ? "TOKEN_EXPIRED" : "NO_ACCESS" },
      }));
      const onUnauthorized = vi.fn();
      const api = createApiClient({
        adapter,
        configure: createAuthInterceptor({
          getAccessToken: () => "a",
          isUnauthorized: (error) =>
            (error.response?.data as { code?: string } | undefined)?.code ===
            "TOKEN_EXPIRED",
          onUnauthorized,
        }),
      });

      await expect(api.get("/reports")).rejects.toThrow(/401/);
      expect(onUnauthorized).not.toHaveBeenCalled();

      await expect(api.get("/expired")).rejects.toThrow(/401/);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);

      const results = await Promise.allSettled([api.get("/expired"), api.get("/expired?x")]);
      expect(results).toMatchObject([
        { reason: { config: { url: "/expired" } } },
        { reason: { config: { url: "/expired?x" } } },
      ]);
      expect(onUnauthorized).toHaveBeenCalledTimes(2);
    });
  });
});

/** Server that accepts a request only while its session cookie is fresh. */
const createCookieServer = () => {
  const session = { fresh: false };
  const server = createMockAdapter(() =>
    session.fresh ? { data: "ok" } : { status: 401 }
  );
  return { ...server, session };
};

describe("createAuthInterceptor with cookieAuth", () => {
  it("refreshes once and retries without an Authorization header", async () => {
    const { adapter, calls, session } = createCookieServer();
    const refreshTokens = vi.fn(async () => {
      session.fresh = true;
    });
    const onRefreshSuccess = vi.fn();
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        cookieAuth: true,
        refreshTokens,
        onRefreshSuccess,
      }),
    });

    const results = await Promise.all([api.get("/a"), api.get("/b")]);
    expect(results).toEqual(["ok", "ok"]);
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(onRefreshSuccess).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => header(c, "Authorization"))).toEqual(
      calls.map(() => undefined)
    );
  });

  it("does not refresh again for a 401 that lands after a refresh finished", async () => {
    let fresh = false;
    let slowCalls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    const { adapter } = createMockAdapter(async (config) => {
      // The first /slow was sent with the old cookie; its 401 arrives late.
      if (config.url === "/slow" && slowCalls++ === 0) {
        await slowGate;
        return { status: 401 };
      }
      return fresh ? { data: "ok" } : { status: 401 };
    });
    const refreshTokens = vi.fn(async () => {
      fresh = true;
    });
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({ cookieAuth: true, refreshTokens }),
    });

    const slow = api.get("/slow");
    await expect(api.get("/fast")).resolves.toBe("ok");
    releaseSlow();
    await expect(slow).resolves.toBe("ok");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("calls onRefreshFailure when the refresh rejects", async () => {
    const { adapter } = createCookieServer();
    const onRefreshFailure = vi.fn();
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({
        cookieAuth: true,
        refreshTokens: async () => {
          throw new Error("session ended");
        },
        onRefreshFailure,
      }),
    });

    await expect(api.get("/me")).rejects.toThrow("session ended");
    expect(onRefreshFailure).toHaveBeenCalledTimes(1);
  });

  it("calls onUnauthorized without refreshTokens", async () => {
    const { adapter } = createCookieServer();
    const onUnauthorized = vi.fn();
    const api = createApiClient({
      adapter,
      configure: createAuthInterceptor({ cookieAuth: true, onUnauthorized }),
    });

    await expect(api.get("/me")).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
