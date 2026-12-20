# createAuthInterceptor — Full Reference

Built-in utility that wires up Bearer token auth on every request, coalesces concurrent 401s into one refresh, retries queued requests with the fresh token, and handles logout on failure.

## Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `cookieAuth` | `boolean` | No | The login is kept in cookies: no token is read or attached |
| `getAccessToken` | `() => string \| null \| Promise<string \| null>` | Unless `cookieAuth` | Returns current access token |
| `getRefreshToken` | `() => string \| null \| Promise<string \| null>` | No | Returns current refresh token |
| `refreshTokens` | `(ctx: { refreshToken, error }) => Promise<{ accessToken, refreshToken? }>` | No | Async refresh routine; **must return `{ accessToken }`** (with `cookieAuth`, resolves with nothing). Leave out if there is no refresh token |
| `setTokens` | `(tokens) => void \| Promise<void>` | No | Persist tokens after refresh |
| `headerName` | `string` | No | Auth header name (default: `"Authorization"`) |
| `formatToken` | `(token: string) => string` | No | Token formatter (default: `t => "Bearer " + t`) |
| `shouldSkipAuth` | `(config) => boolean` | No | Skip auth for matched endpoints |
| `shouldRefresh` | `(error) => boolean` | No | Trigger refresh on this error (default: 401) |
| `onRefreshSuccess` | `(tokens) => void \| Promise<void>` | No | Hook after successful refresh |
| `onRefreshFailure` | `(error) => void \| Promise<void>` | No | Hook after failed refresh (use for logout) |
| `onUnauthorized` | `(error) => void \| Promise<void>` | No | Without `refreshTokens`: hook for an ended login (use for logout) |
| `isUnauthorized` | `(error) => boolean` | No | Without `refreshTokens`: does this error mean the login ended (default: 401) |
| `refreshTimeoutMs` | `number` | No | Reject a refresh that takes longer than this (default: `30000`; `0` disables) |

**Per request:** pass `skipAuth: true` in any request config, including `api.stream()` and `useStream`, to send it without the token and without refresh-on-401.

## Production Setup

```typescript
import { createApiClient, createAuthInterceptor } from "react-query-ease";
import axios from "axios";

interface TokenStore {
  accessToken: string | null;
  refreshToken: string | null;
}

const tokens: TokenStore = {
  accessToken: localStorage.getItem("accessToken"),
  refreshToken: localStorage.getItem("refreshToken"),
};

const saveTokens = (accessToken: string, refreshToken?: string | null) => {
  tokens.accessToken = accessToken;
  localStorage.setItem("accessToken", accessToken);
  if (refreshToken) {
    tokens.refreshToken = refreshToken;
    localStorage.setItem("refreshToken", refreshToken);
  }
};

const clearTokens = () => {
  tokens.accessToken = null;
  tokens.refreshToken = null;
  localStorage.removeItem("accessToken");
  localStorage.removeItem("refreshToken");
};

const authInterceptor = createAuthInterceptor({
  getAccessToken: () => tokens.accessToken,
  getRefreshToken: () => tokens.refreshToken,

  refreshTokens: async ({ refreshToken }) => {
    // Separate axios call. To use the api client, add { skipAuth: true }
    // (see "Refreshing through the same client" below)
    const response = await axios.post<{
      accessToken: string;
      refreshToken: string;
    }>("https://auth.example.com/oauth/refresh", {
      refresh_token: refreshToken,
    });
    saveTokens(response.data.accessToken, response.data.refreshToken);
    return response.data;
  },

  headerName: "Authorization",
  formatToken: (token) => `Bearer ${token}`,

  shouldSkipAuth: (config) =>
    !!config.url &&
    ["/login", "/register", "/oauth/token"].some((p) => config.url!.includes(p)),

  shouldRefresh: (error) => error.response?.status === 401,

  onRefreshSuccess: (result) => {
    console.log("Tokens refreshed");
  },

  onRefreshFailure: (error) => {
    console.error("Refresh failed, logging out", error);
    clearTokens();
    if (typeof window !== "undefined") {
      window.location.assign("/login?session_expired=true");
    }
  },
});

export const api = createApiClient({
  baseURL: "https://api.example.com/v1",
  configure: authInterceptor,
});
```

## Refreshing through the same client

Mark the refresh request with `skipAuth: true`. Without it, a 401 from the refresh endpoint waits on the refresh already in progress (until `refreshTimeoutMs`).

```typescript
let api: ReturnType<typeof createApiClient>;

api = createApiClient({
  baseURL: "https://api.example.com/v1",
  configure: createAuthInterceptor({
    getAccessToken: () => tokens.accessToken,
    getRefreshToken: () => tokens.refreshToken,
    refreshTokens: ({ refreshToken }) =>
      api.post<{ accessToken: string; refreshToken: string }>(
        "/oauth/refresh",
        { refresh_token: refreshToken },
        { skipAuth: true }
      ),
    setTokens: ({ accessToken, refreshToken }) => saveTokens(accessToken, refreshToken),
  }),
});
```

## Choose when to refresh

`shouldRefresh` replaces the default `401` check, so check the status yourself. Here only a `401` or `403` with the code `TOKEN_EXPIRED` refreshes. Use whatever field and code the server returns.

```typescript
import type { AxiosError } from "axios";

type ErrorBody = {
  code?: string;
};

const auth = createAuthInterceptor({
  // ...getAccessToken, refreshTokens and the other options
  shouldRefresh: (error) => {
    const { status, data } = (error as AxiosError<ErrorBody>).response ?? {};
    return (status === 401 || status === 403) && data?.code === "TOKEN_EXPIRED";
  },
});
```

## Without a refresh token

If the server gives only an access token, leave out `refreshTokens`. A `401` then runs `onUnauthorized`, once for requests that fail at the same time, and each request still fails with its `401` error. Keep `skipAuth: true` on the login request, so a wrong password does not start a redirect.

```typescript
const auth = createAuthInterceptor({
  getAccessToken: () => localStorage.getItem("accessToken"),
  onUnauthorized: () => {
    localStorage.removeItem("accessToken");
    window.location.assign("/login");
  },
});
```

A server may also send `401` when the user has no access to a feature. That should not log them out, so use `isUnauthorized` to pick the errors that mean the login has ended. Use whatever field and code the server returns.

```typescript
import type { AxiosError } from "axios";

type ErrorBody = {
  code?: string;
};

const auth = createAuthInterceptor({
  // ...getAccessToken and onUnauthorized
  isUnauthorized: (error) => {
    const { status, data } = (error as AxiosError<ErrorBody>).response ?? {};
    return status === 401 && data?.code === "TOKEN_EXPIRED";
  },
});
```

In this mode `shouldRefresh` and `onRefreshFailure` are ignored.

## Cookie auth

If the server keeps the login in cookies, pass `cookieAuth: true`. The token options (`getAccessToken`, `getRefreshToken`, `setTokens`, `headerName`, `formatToken`) are not used, and `refreshTokens` only has to renew the cookie. Without `refreshTokens`, a `401` runs `onUnauthorized`.

```typescript
const auth = createAuthInterceptor({
  cookieAuth: true,
  refreshTokens: async () => {
    await api.post("/auth/refresh", {}, { skipAuth: true });
  },
  onRefreshFailure: () => {
    window.location.assign("/login");
  },
});

export const api = createApiClient({
  baseURL: "https://api.example.com",
  withCredentials: true,
  configure: auth,
});
```

## Chaining Multiple Interceptors

Use the `configure` callback to apply multiple interceptors in order:

```typescript
import type { AxiosInstance } from "axios";
import { createApiClient, createAuthInterceptor } from "react-query-ease";

const headerInterceptor = (instance: AxiosInstance) => {
  instance.interceptors.request.use((config) => {
    config.headers["X-Correlation-ID"] = crypto.randomUUID();
    config.headers["X-Tenant-ID"] = "tenant_12345";
    return config;
  });
};

const loggingInterceptor = (instance: AxiosInstance) => {
  instance.interceptors.request.use((config) => {
    console.log(`[REQ] ${config.method?.toUpperCase()} ${config.url}`);
    return config;
  });
  instance.interceptors.response.use(
    (res) => {
      console.log(`[RES] ${res.status} ${res.config.url}`);
      return res;
    },
    (err) => {
      console.error(`[ERR] ${err.response?.status} ${err.config?.url}`);
      return Promise.reject(err);
    }
  );
};

export const api = createApiClient({
  baseURL: "https://api.example.com",
  configure: (instance) => {
    headerInterceptor(instance);  // 1. trace headers
    loggingInterceptor(instance); // 2. logging
    authInterceptor(instance);    // 3. auth last
  },
});
```

Apply `createAuthInterceptor` once per instance. A second registration is ignored, with a dev-mode warning.

One interceptor = one token source = one shared refresh: apply the same `createAuthInterceptor(...)` result to every client that shares tokens, and they share a single in-flight refresh. Give clients with separate token sources their own `createAuthInterceptor` call. Locking across browser tabs is not covered: let the server accept a concurrent refresh for a short grace window, or coordinate inside `refreshTokens` (e.g. `navigator.locks`).

## How Concurrency Coalescing Works

When multiple requests get a 401 simultaneously, on one client or on several clients that share the same `createAuthInterceptor(...)` result:

1. First 401 triggers a refresh; sets an in-flight promise shared by every client using that interceptor
2. All subsequent 401s queue behind that same promise (no duplicate refresh calls)
3. Once refresh resolves, `setTokens` and `onRefreshSuccess` run once, and all queued requests retry with the new token
4. If refresh fails, or doesn't settle within `refreshTimeoutMs`, all queued requests reject and `onRefreshFailure` fires once. A refresh that succeeds after timing out still passes its tokens to `setTokens` (not `onRefreshSuccess`), unless the tokens changed in the meantime (e.g. cleared on logout)
5. A late 401 that arrives after the refresh finished is retried with the current token, without a second refresh, if `getAccessToken()` now returns a different token than the request was sent with. With `cookieAuth`, it is retried without a second refresh if one succeeded after the request was sent

Separate `createAuthInterceptor` calls have independent in-flight refreshes. This works for both Axios requests (`useQuery`/`useMutation`) and streams (`useStream`, `api.stream()`), since streams go through the same Axios instance.
