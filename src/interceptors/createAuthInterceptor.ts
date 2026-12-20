import {
  AxiosError,
  AxiosHeaders,
  AxiosInstance,
  InternalAxiosRequestConfig,
} from "axios";
import { registerAuth, hasAuth } from "../internal/authRegistry";
import { devWarnOnce } from "../internal/devWarn";

declare module "axios" {
  interface AxiosRequestConfig {
    /**
     * Skip the auth interceptor for this request: no token is attached and a
     * 401 will not trigger a refresh. Use it for the refresh call itself.
     */
    skipAuth?: boolean;
  }
}

type MaybePromise<T> = T | Promise<T>;

const defaultShouldRefresh = (error: AxiosError) =>
  error.response?.status === 401;

const ensureHeaders = (
  config: InternalAxiosRequestConfig,
  headerName: string,
  value: string
) => {
  if (!config.headers) {
    config.headers = new AxiosHeaders();
  }

  const headers = config.headers as AxiosHeaders & {
    [key: string]: unknown;
  };

  if (typeof headers.set === "function") {
    headers.set(headerName, value);
    return;
  }

  (config.headers as Record<string, unknown>)[headerName] = value;
};

const resolveMaybePromise = async <T>(value: MaybePromise<T>) => value;

export type RefreshContext = {
  accessToken?: string | null;
  refreshToken?: string | null;
  error: AxiosError;
};

export type RefreshResult = {
  accessToken: string;
  refreshToken?: string | null;
  [key: string]: unknown;
};

type AuthRequestConfig = InternalAxiosRequestConfig & {
  __isRetryRequest?: boolean;
  /** The access token this request was sent with (null if none). */
  __sentAccessToken?: string | null;
};

export type AuthInterceptorOptions<
  TResult extends RefreshResult = RefreshResult,
> = {
  getAccessToken: () => MaybePromise<string | null | undefined>;
  getRefreshToken?: () => MaybePromise<string | null | undefined>;
  /**
   * Gets new tokens. Leave it out if the server issues only an access token:
   * a `401` then calls `onUnauthorized` and the request fails with that error.
   */
  refreshTokens?: (context: RefreshContext) => Promise<TResult>;
  setTokens?: (tokens: TResult) => MaybePromise<void>;
  headerName?: string;
  formatToken?: (token: string) => string;
  shouldSkipAuth?: (config: InternalAxiosRequestConfig) => boolean;
  shouldRefresh?: (error: AxiosError) => boolean;
  /**
   * Used only without `refreshTokens`: whether this error means the login is no
   * longer valid. Return `false` for a `401` that only denies access to a
   * feature. Default: any `401`.
   */
  isUnauthorized?: (error: AxiosError) => boolean;
  /**
   * Used only without `refreshTokens`: runs when `isUnauthorized` matches, once
   * for requests that fail at the same time. Use it for logout.
   */
  onUnauthorized?: (error: AxiosError) => MaybePromise<void>;
  onRefreshSuccess?: (tokens: TResult) => MaybePromise<void>;
  onRefreshFailure?: (error: unknown) => MaybePromise<void>;
  /**
   * Reject a pending refresh after this many milliseconds, so requests
   * waiting on it fail instead of hanging. Set to `0` to disable.
   * If the refresh still succeeds after timing out, its tokens are passed to
   * `setTokens` (but not `onRefreshSuccess`), unless the current tokens
   * changed in the meantime, e.g. `onRefreshFailure` cleared them.
   * Default: `30000`.
   */
  refreshTimeoutMs?: number;
};

const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;

const withTimeout = <T>(
  promise: Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<T> => {
  if (!(ms > 0)) return promise;

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(
        new Error(`Auth interceptor: token refresh timed out after ${ms}ms`)
      );
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
};

/**
 * Creates an auth interceptor for one token source.
 *
 * Every Axios instance you apply the returned function to shares one
 * in-flight refresh: when several clients get a 401 at once, `refreshTokens`
 * runs once and all of them retry with the result. Clients with separate
 * token sources should each get their own `createAuthInterceptor` call, which
 * gives them independent refreshes.
 */
export const createAuthInterceptor = <
  TResult extends RefreshResult = RefreshResult,
>(
  options: AuthInterceptorOptions<TResult>
) => {
  const {
    getAccessToken,
    getRefreshToken,
    // Without a refresh function, every refresh fails with the request's error.
    refreshTokens = ({ error }: RefreshContext) => Promise.reject(error),
    setTokens,
    headerName = "Authorization",
    formatToken = (token: string) => `Bearer ${token}`,
    shouldSkipAuth,
    shouldRefresh = defaultShouldRefresh,
    isUnauthorized = defaultShouldRefresh,
    onUnauthorized,
    onRefreshSuccess,
    onRefreshFailure,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  } = options;

  const canRefresh = !!options.refreshTokens;
  const unusedOptions = canRefresh
    ? (["isUnauthorized", "onUnauthorized"] as const)
    : (["shouldRefresh", "onRefreshFailure"] as const);
  for (const name of unusedOptions) {
    if (options[name]) {
      devWarnOnce(
        `auth-unused-${name}`,
        `createAuthInterceptor ignores ${name} ${canRefresh ? "when refreshTokens is set" : "without refreshTokens"}.`
      );
    }
  }

  const isAuthSkipped = (config: InternalAxiosRequestConfig) =>
    config.skipAuth === true || !!shouldSkipAuth?.(config);

  // One in-flight refresh per createAuthInterceptor() call, shared by every
  // instance it is applied to. With rotating refresh tokens, a second
  // concurrent refresh would reuse the refresh token and could revoke the
  // session.
  let refreshPromise: Promise<TResult> | null = null;

  const attachAccessToken = async (
    config: InternalAxiosRequestConfig
  ): Promise<InternalAxiosRequestConfig> => {
    if (isAuthSkipped(config)) {
      return config;
    }

    const token = await resolveMaybePromise(getAccessToken());
    (config as AuthRequestConfig).__sentAccessToken = token || null;
    if (!token) {
      return config;
    }

    ensureHeaders(config, headerName, formatToken(token));
    return config;
  };

  // A refresh that timed out may still succeed on the server. With rotating
  // refresh tokens, the server has then already replaced the refresh token we
  // hold, so dropping the result would make the next refresh reuse a spent
  // token and could revoke the session. Store the late tokens, but only if
  // nothing changed the tokens since this refresh started: if the app cleared
  // them (logout in onRefreshFailure) or a newer refresh stored new ones,
  // the late result is stale and is dropped.
  const keepLateResult = (pending: Promise<TResult>, context: RefreshContext) => {
    pending
      .then(async (late) => {
        if (!late?.accessToken) return;
        const [accessToken, refreshToken] = await Promise.all([
          resolveMaybePromise(getAccessToken()),
          getRefreshToken ? resolveMaybePromise(getRefreshToken()) : null,
        ]);
        if (
          (accessToken ?? null) !== context.accessToken ||
          (refreshToken ?? null) !== context.refreshToken
        ) {
          return;
        }
        await setTokens?.(late);
      })
      // Nobody is waiting on this refresh any more; its failure was already
      // reported through onRefreshFailure when it timed out.
      .catch(() => {});
  };

  const queueRefresh = async (error: AxiosError) => {
    if (!refreshPromise) {
      refreshPromise = (async () => {
        const [accessToken, refreshToken] = await Promise.all([
          resolveMaybePromise(getAccessToken()),
          getRefreshToken ? resolveMaybePromise(getRefreshToken()) : null,
        ]);
        const context: RefreshContext = {
          accessToken: accessToken ?? null,
          refreshToken: refreshToken ?? null,
          error,
        };
        const pending = refreshTokens(context);
        const result = await withTimeout(pending, refreshTimeoutMs, () =>
          keepLateResult(pending, context)
        );
        if (!result?.accessToken) {
          throw new Error(
            "Auth interceptor: refreshTokens resolved without an access token"
          );
        }

        await setTokens?.(result);
        await onRefreshSuccess?.(result);
        return result;
      })()
        .catch(async (refreshError) => {
          if (canRefresh) {
            await onRefreshFailure?.(refreshError);
          } else {
            await onUnauthorized?.(error);
          }
          throw refreshError;
        })
        .finally(() => {
          refreshPromise = null;
        });
    }

    return refreshPromise;
  };

  return (instance: AxiosInstance) => {
    if (hasAuth(instance)) {
      devWarnOnce(
        "auth-registered-twice",
        "createAuthInterceptor was applied to the same Axios instance more than once. The extra registration is ignored."
      );
      return;
    }

    instance.interceptors.request.use(attachAccessToken);

    registerAuth(instance);

    instance.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        const config = error.config as AuthRequestConfig | undefined;

        if (
          !config ||
          config.__isRetryRequest ||
          isAuthSkipped(config) ||
          !(canRefresh ? shouldRefresh : isUnauthorized)(error)
        ) {
          throw error;
        }

        config.__isRetryRequest = true;

        // Stale 401: the request went out with a token that has since been
        // replaced (a refresh started by another request, on this or any other
        // instance using this interceptor, finished first). Retry with the
        // current token instead of refreshing again, which would needlessly
        // spend a rotating refresh token.
        if (!refreshPromise) {
          const currentToken = await resolveMaybePromise(getAccessToken());
          if (currentToken && currentToken !== config.__sentAccessToken) {
            return instance.request(config);
          }
        }

        const tokens = await queueRefresh(error);
        ensureHeaders(config, headerName, formatToken(tokens.accessToken));
        return instance.request(config);
      }
    );
  };
};
