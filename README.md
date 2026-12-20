# react-query-ease

[![npm version](https://img.shields.io/npm/v/react-query-ease.svg)](https://www.npmjs.com/package/react-query-ease)
[![npm downloads](https://img.shields.io/npm/dm/react-query-ease.svg)](https://www.npmjs.com/package/react-query-ease)
[![bundle size](https://img.shields.io/bundlephobia/minzip/react-query-ease)](https://bundlephobia.com/package/react-query-ease)
[![types](https://img.shields.io/npm/types/react-query-ease.svg)](https://www.npmjs.com/package/react-query-ease)
[![license](https://img.shields.io/npm/l/react-query-ease.svg)](./LICENSE)

**Typed Axios + TanStack React Query API clients with token refresh built in.** When several requests get a 401 at once, [one refresh runs and the queued requests retry](#built-in-auth-interceptor-helper), so you don't write that interceptor yourself.

You also get `api.useQuery` / `api.useMutation` with no query function per endpoint, automatic cache invalidation, and streaming hooks that share the same auth.

### Features

- 🔐 **Single-flight token refresh.** `createAuthInterceptor` attaches tokens and refreshes once when several requests get a 401 at the same time, then retries the queued requests.
- 🧩 **One client per service.** `createApiClient({ baseURL })` gives you `useQuery`, `useMutation`, and plain `get/post/put/patch/delete` helpers.
- 🔁 **Auto cache invalidation.** `keyToInvalidate: ["todos"]` refetches queries after a successful mutation, or build the keys from the response: `(todo, vars) => [["todo", vars.id]]`.
- 🚀 **Prefetching, SSR and Suspense.** `api.queryOptions()` returns the exact `{ queryKey, queryFn }` the hook uses, for `prefetchQuery`, Next.js `HydrationBoundary`, `useSuspenseQuery`, `useQueries` and `setQueryData`.
- 🌊 **Streaming hooks.** `useStream` streams chunked and SSE responses, such as LLM or AI chat output, and shares the same auth refresh.
- 🦺 **TypeScript-first.** Generic `TData` / `TError` / `TVariables`, a `select` that can change the data's type, and your registered `defaultError` (e.g. `AxiosError`) used by every hook.
- ⚛️ **Works with React and Next.js.** Ships ESM and CJS, tree-shakeable with `sideEffects: false`.

### Install

```bash
npm install react-query-ease axios @tanstack/react-query
```

Requires `@tanstack/react-query` 5, `axios` 1.21.1 or later and React 18 or later.

### Quick example

```tsx
import { createApiClient } from "react-query-ease";

const api = createApiClient({
  baseURL: "https://api.example.com",
});

const useTodos = () => {
  const query = api.useQuery({
    url: "/todos",
    method: "GET",
    key: ["todos"],
    // All Axios config props (headers, timeout, etc.) and React Query options (staleTime, enabled, etc.) can be passed directly
  });

  return {
    todos: query.data ?? [],
    isLoadingTodos: query.isLoading,
    ...query,
  };
};

const useCreateTodo = () => {
  const mutation = api.useMutation({
    url: "/todos",
    method: "POST",
    keyToInvalidate: ["todos"],
    // All Axios config props and React Query options can be passed directly
  });

  return {
    createTodo: mutation.mutate,
    isCreatingTodo: mutation.isPending,
    ...mutation,
  };
};

// For dynamic URLs in mutations (e.g., `/todos/${id}`), use a function:
const useUpdateTodo = () => {
  const mutation = api.useMutation({
    url: (variables) => `/todos/${variables.id}`, // Dynamic URL from variables
    method: "PATCH",
    keyToInvalidate: ["todos"],
  });

  return {
    updateTodo: mutation.mutate,
    isUpdatingTodo: mutation.isPending,
    ...mutation,
  };
};

function TodoList() {
  const { todos, isLoadingTodos } = useTodos();
  const { createTodo, isCreatingTodo } = useCreateTodo();

  if (isLoadingTodos) return <p>Loading...</p>;

  return (
    <>
      <button
        disabled={isCreatingTodo}
        onClick={() => createTodo({ title: "Buy milk" })}
      >
        Add todo
      </button>
      <ul>
        {todos.map((todo) => (
          <li key={todo.id}>{todo.title}</li>
        ))}
      </ul>
    </>
  );
}
```

Want the full CRUD + folder structure walkthrough? Check [examples/todo-crud.md](examples/todo-crud.md). Need interceptor reference? See [examples/interceptors.md](examples/interceptors.md). For native streaming, check the [Streaming Guide](examples/streaming.md).

### Why not just TanStack Query + Axios?

TanStack Query handles caching, not HTTP: you still write a query function for every endpoint, an Axios instance, invalidation logic and token refresh, in every app. react-query-ease is that layer, written once, tested, and built **on top of** TanStack Query, so you keep everything it gives you.

**With TanStack Query + Axios:**

```tsx
const http = axios.create({ baseURL: "/api" });

const useTodos = (page: number) =>
  useQuery({
    queryKey: ["todos", { page }],
    queryFn: ({ signal }) =>
      http.get<Todo[]>("/todos", { params: { page }, signal }).then((r) => r.data),
  });

const useCreateTodo = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (todo: NewTodo) => http.post<Todo>("/todos", todo).then((r) => r.data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["todos"] }),
  });
};
```

**With react-query-ease:**

```tsx
const api = createApiClient({ baseURL: "/api" });

const useTodos = (page: number) =>
  api.useQuery<Todo[]>({ url: "/todos", key: ["todos"], params: { page } });

const useCreateTodo = () =>
  api.useMutation<Todo, unknown, NewTodo>({ url: "/todos", method: "POST", keyToInvalidate: ["todos"] });
```

What you stop writing by hand:

| | TanStack Query + Axios | react-query-ease |
|---|---|---|
| Query function per endpoint | You write it | Built from `url`, `method` and `params` |
| `params` in the query key | Easy to forget, which serves stale pages | Added for you |
| Cancellation on unmount | Pass `signal` yourself, every time | On by default |
| Invalidate after a mutation | `useQueryClient` + `onSuccess` | `keyToInvalidate: ["todos"]` |
| Unwrapping `response.data` | Every call | Done for you |
| Prefetch, SSR, `useSuspenseQuery` | Rebuild the same key and query function again | `api.queryOptions({ ... })`, the same object the hook uses |
| Token refresh on 401 | Write your own interceptor, queue and retry | `createAuthInterceptor`: one refresh for many concurrent 401s, then retries |
| Streaming (SSE, LLM output) | `experimental_streamedQuery`, fed by a `fetch` reader you write | `useStream`, sharing the same auth and refresh |

Nothing is hidden: every TanStack Query option (`staleTime`, `enabled`, `select`, …) and every Axios option (`headers`, `timeout`, …) still works on the same hook, and `useQueryClient`, devtools and `invalidateQueries` work as usual.

### How it compares

| | react-query-ease | [react-query-kit](https://github.com/liaoliao666/react-query-kit) | [axios-auth-refresh](https://github.com/Flyrell/axios-auth-refresh) |
|---|---|---|---|
| What it is | API client with React Query hooks and auth | Factories for reusable, type-safe React Query hooks | Axios interceptor for refreshing auth |
| HTTP client | Axios | Any: you write the `fetcher` | Axios |
| One refresh for concurrent 401s | Built in | Not built in | Built in |
| Attaching the access token | Built in | Not built in | You add a request interceptor |
| Infinite query factory | No: use TanStack's `useInfiniteQuery` | `createInfiniteQuery` | Not a React Query library |
| Streaming hook | `useStream` | Not built in | Not built in |

Choose **react-query-kit** if you use `fetch` or another client, or want typed key factories, middleware or infinite query factories. Choose **axios-auth-refresh** if you only need the refresh and not the hooks, for example outside React. The two can be used together. This table is based on each project's documentation as of December 2026.

### When to use it

TanStack Query gives you caching, background refetching, retries and request deduplication. react-query-ease adds the HTTP layer on top: the Axios client, query functions, cache keys, invalidation and token refresh. Use the two together when:

- **Your app talks to one or more REST/JSON APIs** and has more than a handful of endpoints, so writing a query function and key for each one is real repetition.
- **You want Axios features**, such as interceptors, `baseURL`, default headers, timeouts and typed errors with `AxiosError`.
- **Your API uses access and refresh tokens.** `createAuthInterceptor` handles the 401 → refresh → retry flow, including many requests failing at once.
- **Mutations should refresh lists**, for example creating a todo refetches `["todos"]`, without wiring `useQueryClient` into every hook.
- **You stream responses**, such as LLM or AI chat output over SSE, and want streaming to share the same client, auth and refresh as your other requests.
- **You're on React or Next.js client components** and want typed hooks per service, with one client per backend, for example `authApi`, `billingApi`.

**When you don't need it:**

- Your backend has an OpenAPI spec: a code generator such as Orval can generate typed hooks for you.
- You only call one or two endpoints: plain TanStack Query is fine.
- You use GraphQL: use a GraphQL client such as Apollo or urql, or TanStack Query with a GraphQL fetcher.
- You fetch only on the server, in React Server Components or route handlers, and never on the client: React Query's hooks run only in client components. (Prefetching on the server to hydrate client components is supported; see [Prefetching, SSR and TanStack's own hooks](#prefetching-ssr-and-tanstacks-own-hooks).)

### Prefetching, SSR and TanStack's own hooks

`api.queryOptions(args)` takes the same arguments as `api.useQuery` and returns the exact `{ queryKey, queryFn, ...options }` the hook builds, `params` included in the key. Pass it to anything in TanStack Query:

```tsx
const todoQuery = (id: number) =>
  api.queryOptions<Todo>({ key: ["todos", id], url: `/todos/${id}` });

await queryClient.prefetchQuery(todoQuery(1));          // prefetch / Next.js SSR + HydrationBoundary
const todo = await queryClient.ensureQueryData(todoQuery(1));
queryClient.setQueryData(todoQuery(1).queryKey, updated);

const { data } = useSuspenseQuery(todoQuery(1));
const results = useQueries({ queries: ids.map(todoQuery) });
```

**Next.js App Router.** Keep the client and the query builders in a file without `"use client"`, so Server Components can import them:

```tsx
// lib/api/queries.ts (no "use client")
export const todosQuery = () => api.queryOptions<Todo[]>({ key: ["todos"], url: "/todos" });

// app/todos/page.tsx (Server Component)
import { dehydrate, HydrationBoundary, QueryClient } from "@tanstack/react-query";

export default async function TodosPage() {
  const queryClient = new QueryClient();
  await queryClient.prefetchQuery(todosQuery());
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Todos /> {/* "use client": useQuery(todosQuery()) or api.useQuery with the same args */}
    </HydrationBoundary>
  );
}
```

On the server, `baseURL` must be absolute, and a token getter that reads `localStorage` won't work there. Forward cookies or headers yourself, or use a separate server client. Set a `staleTime` above `0` on the client so hydrated data isn't refetched straight away.

### Dynamic invalidation

`keyToInvalidate` can be a function of the response and the variables:

```ts
api.useMutation<Todo, AxiosError, UpdateInput>({
  url: ({ id }) => `/todos/${id}`,
  method: "PATCH",
  keyToInvalidate: (todo, vars) => [["todos", vars.id], ["lists", todo.listId]],
});
```

### Types

- **`select` can change the data's shape.** The third generic is the selected type: `api.useQuery<Todo[], AxiosError, number>({ ..., select: (todos) => todos.length })`. Without explicit generics it's inferred from `select`: `select: (todos: Todo[]) => todos.map((t) => t.title)` gives `data: string[] | undefined`.
- **The error type follows React Query's default.** Register your error type once and every hook uses it:

```ts
declare module "@tanstack/react-query" {
  interface Register {
    defaultError: AxiosError;
  }
}
```

### Request helpers

Outside of hooks, every client also has plain request helpers. Each one resolves to the response body (`response.data`).

| Helper | Forms |
|---|---|
| `api.get(url, config?)` | Same as Axios |
| `api.delete(url, config?)` | Same as Axios. A body goes in `config.data` |
| `api.post` / `api.put` / `api.patch` | `(url, data, config)`, like Axios. `data` and `config` are optional. |
| `api.request(config)` | Any request |

```ts
await api.post("/todos", { title: "Buy milk" });
await api.post("/todos", { title: "Buy milk" }, { timeout: 5000 }); // with config
await api.post("/logout", {}, { timeout: 5000 });                   // no body: pass {}
```

> **Upgrading to 1.2.0:** the second argument is now always the body. Change `api.post(url, { data })` to `api.post(url, data)`, and `api.post(url, config)` to `api.post(url, {}, config)`.

### Built-in auth interceptor helper

```ts
import { createApiClient, createAuthInterceptor } from "react-query-ease";

const tokens = {
  access: null as string | null,
  refresh: null as string | null,
};

const authInterceptor = createAuthInterceptor({
  getAccessToken: () => tokens.access,
  getRefreshToken: () => tokens.refresh,
  refreshTokens: async () => {
    const result = await fetch("/auth/refresh", {
      method: "POST",
      body: JSON.stringify({ refresh_token: tokens.refresh }),
    }).then((res) => res.json());

    tokens.access = result.accessToken;
    tokens.refresh = result.refreshToken;

    return result;
  },
});

export const secureApi = createApiClient({
  baseURL: "/api",
  configure: authInterceptor,
});
```

`createAuthInterceptor` wires up access-token headers, coalesces simultaneous refreshes, retries queued requests with the fresh token, and allows you to plug in logout/error handling via the options object.

One interceptor = one token source = one shared refresh. Apply the same `createAuthInterceptor(...)` result to every client that uses the same tokens (for example, one client per backend service), and concurrent 401s across all of them trigger a single `refreshTokens` call. Clients with separate token sources should each get their own `createAuthInterceptor` call. The interceptor never reads or writes storage itself: tokens go through your `getAccessToken` / `getRefreshToken` / `refreshTokens` / `setTokens` callbacks, wherever they live.

If your server issues only an access token, leave out `refreshTokens` and pass `onUnauthorized` to log the user out. If it also sends `401` when a user has no access to a feature, use `isUnauthorized` to tell the two apart.

If your server keeps the login in cookies, pass `cookieAuth: true`. There are no tokens to read or attach, and `refreshTokens` only has to renew the cookie:

```ts
export const api = createApiClient({
  baseURL: "https://api.example.com",
  withCredentials: true, // send cookies to another origin
  configure: createAuthInterceptor({
    cookieAuth: true,
    refreshTokens: async () => {
      await api.post("/auth/refresh", {}, { skipAuth: true });
    },
    onRefreshFailure: () => window.location.assign("/login"),
  }),
});
```

The shared refresh covers one page. It doesn't lock across browser tabs. If tabs share tokens, have the server accept a concurrent refresh for a short grace window, or coordinate inside `refreshTokens` (for example with `navigator.locks.request("auth-refresh", ...)`).
If your refresh call goes through the same client, mark it with `skipAuth: true`. Otherwise its own 401 would wait on the refresh that is already running:

```ts
let api: ReturnType<typeof createApiClient>;

api = createApiClient({
  baseURL: "/api",
  configure: createAuthInterceptor({
    getAccessToken: () => tokens.access,
    refreshTokens: () =>
      api.post<{ accessToken: string }>(
        "/auth/refresh",
        { refresh_token: tokens.refresh },
        { skipAuth: true }
      ),
    setTokens: (t) => {
      tokens.access = t.accessToken;
    },
  }),
});
```

A pending refresh is rejected after `refreshTimeoutMs` (default `30000`; `0` disables it), so requests fail instead of hanging. If that refresh still succeeds afterwards, its tokens are passed to `setTokens` (so a rotated refresh token isn't lost), unless your tokens changed in the meantime, for example because `onRefreshFailure` logged the user out.

### Options

| Option | Where | Default | What it does |
|---|---|---|---|
| `paramsInKey` | `createApiClient`, `useQuery` | `true` | Appends `params` to the query key, so each set of params is cached separately. Queries without `params` are unaffected. |
| `cancelable` | `createApiClient` | `true` | Passes React Query's `AbortSignal` to Axios, so `cancelQueries()` and unmounting abort in-flight requests. |
| `axios` | `useQuery`, `useMutation` | — | Axios config merged last. Use it for any Axios option you want to set explicitly. |
| `keyToInvalidate` | `useMutation` | — | Keys to invalidate after success: a string, a list of keys, or `(data, variables) => keys`. An array is always a list, so a key with more than one part needs its own brackets: `[["billing", "invoices"]]`. |
| `body` | `useMutation` | — | `(variables) => body`. Builds the request body. Without it, variables are sent as the body (except for `GET`/`HEAD`) unless `data` is set. |
| `skipAuth` | any request, `stream()` | `false` | Skips the auth interceptor: no token is attached and a 401 doesn't trigger a refresh. |
| `refreshTimeoutMs` | `createAuthInterceptor` | `30000` | Rejects a refresh that takes longer than this. |
| `cookieAuth` | `createAuthInterceptor` | `false` | The login is kept in cookies: no token is read or attached, and `refreshTokens` only renews the cookie. |
| `onUnauthorized` | `createAuthInterceptor` | — | Without `refreshTokens`: runs once when requests fail with an ended login. Use it for logout. |
| `isUnauthorized` | `createAuthInterceptor` | any `401` | Without `refreshTokens`: decides which errors mean the login ended. |

### Claude Code skill

The repo includes an AI agent skill that sets up react-query-ease for you: API clients, typed hooks, auth interceptors and streaming.

**Claude Code plugin** (Claude Code 2.1.275 or later):

```
/plugin install react-query-ease --marketplace dibyajyoti79/react-query-ease
```

On older versions, add the marketplace first, then install:

```
/plugin marketplace add dibyajyoti79/react-query-ease
/plugin install react-query-ease@react-query-ease
```

**Any agent** (Claude Code, Cursor, Copilot, Codex and others), with the [`skills`](https://skills.sh) CLI (Node.js 22.20 or later):

```bash
npx skills add dibyajyoti79/react-query-ease
```

Add `-g` to install it for all your projects. Update it later with `npx skills update`.

The skill runs on its own when you ask your agent about data fetching, React Query or Axios setup. In Claude Code you can also run it directly with `/react-query-ease`.

### Migrating to 1.0

1.0 is the first stable release. Full notes, with the reasons for each change, are in the [changelog](CHANGELOG.md#100).

**Breaking changes**

| Change | What to do |
|---|---|
| TanStack Query v4 is no longer supported (peer range is now `^5.0.0`) | Upgrade to v5 first with TanStack's [migration guide](https://tanstack.com/query/latest/docs/framework/react/guides/migrating-to-v5) and codemod. |
| React 18+ is required | Upgrade React (TanStack Query v5 requires it). |
| axios is a peer dependency (`^1.21.1`) | npm 7+ installs it for you. With pnpm or yarn: `pnpm add axios` / `yarn add axios`. If your app has an older axios, upgrade it: every version before 1.20.0 has security advisories. |
| `error` is typed with React Query's default error (`Error`, or your registered `defaultError`) instead of `unknown` | Register `AxiosError` (see [Types](#types)), or pass `unknown` as the second generic. |
| A failed stream rejects with an `AxiosError` instead of a fetch `Response` error | Read the body from `error.response.data`; `error.response.status` works as before. |
| Streams go through the Axios instance and its interceptors | To skip an interceptor for streams, check `config.responseType === "stream"`. |
| v4 option names (`cacheTime`, `useErrorBoundary`, `keepPreviousData`, `isDataEqual`, `suspense`) are sent to Axios | Use `gcTime`, `throwOnError`, `placeholderData: keepPreviousData`, `structuralSharing`, `useSuspenseQuery`. They already did nothing on v5. |
| Private `instance.__authOptions` / `__queueRefresh` are gone | Keep your own reference to the auth interceptor options. |
| `SimpleApiClient` type removed | Use `ReturnType<typeof createApiClient>`. |

**New in 1.0 (no changes needed):** `api.queryOptions()` for prefetching, SSR and Suspense; `keyToInvalidate` as a function; `select` that can change the data's type; a fix for a stale 401 starting a second token refresh.

Upgrading from 0.3.x? Also read the [0.5.0 notes](CHANGELOG.md#050) for the two behaviour changes and their opt-outs.
