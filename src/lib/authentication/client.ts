import {
  trackRequest,
  transientStatus,
  withRetry,
  type RetryEnv,
  type RetryPolicy,
} from "../network";
import {
  buildSelfServiceUrl,
  SelfServiceConfigError,
  type SelfServiceConfig,
} from "../self-service-config";
import { getSelfServiceConfig } from "../self-service";

export type AuthenticationFailure =
  | "invalidCredentials"
  | "pending"
  | "additional"
  | "passwordRenewal"
  | "expired"
  | "network"
  | "offline"
  | "server"
  | "timeout"
  | "configuration"
  | "malformed"
  | "denied"
  | "cancelled";

export class AuthenticationError extends Error {
  constructor(public readonly code: AuthenticationFailure) {
    // Never include transport errors, response bodies or credentials.
    super(code);
    this.name = "AuthenticationError";
  }
}

export interface CustomerIdentity {
  readonly userId: number;
  readonly username: string;
  readonly officeId?: number | null;
  readonly officeName?: string | null;
  readonly roles: readonly { readonly id: number; readonly name: string }[];
  readonly permissions: readonly string[];
  readonly clients: readonly number[];
}

/** A memory-only capability. No token is exposed to React or the legacy demo client. */
export interface CustomerSession {
  readonly identity: CustomerIdentity;
  /** Local maximum lifetime, independent of the backend's sliding token expiry. */
  readonly expiresAt: number;
  /** Uses this login's pinned tenant and memory-only credential. Never uses demo storage. */
  request(resource: string, options: CustomerRequest): Promise<CustomerResponse>;
    /** Downloads a file using this login's pinned tenant and memory-only credential. */
  download?(
    resource: string,
    options: CustomerRequest,
  ): Promise<CustomerDownloadResponse>;
  /** Forgets the credential immediately; true means the access-token logout was acknowledged. */
  logout(): Promise<boolean>;
}

export type CustomerMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface CustomerRequest {
  method: CustomerMethod;
  body?: unknown;
  signal?: AbortSignal;
  query?: Record<string, string | number>;
  /**
   * The one-time token of a step-up verification, sent as `X-Step-Up-Token`. It is the only extra
   * header a caller can set: `Authorization` and the tenant stay private to the session.
   */
  stepUpToken?: string;
}

export interface CustomerResponse {
  status: number;
  ok: boolean;
  data: unknown;
}

export interface CustomerDownloadResponse {
  status: number;
  ok: boolean;
  blob: Blob;
  contentType: string;
}

const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parseIdentity(data: Record<string, unknown>): CustomerIdentity {
  if (
    !positiveId(data.userId) ||
    !nonempty(data.username) ||
    !Array.isArray(data.permissions) ||
    !data.permissions.every(nonempty) ||
    !Array.isArray(data.roles) ||
    !data.roles.every((role) => object(role) && positiveId(role.id) && nonempty(role.name)) ||
    (data.clients != null && (!Array.isArray(data.clients) || !data.clients.every(positiveId)))
  ) {
    throw new AuthenticationError("malformed");
  }

  return Object.freeze({
    userId: data.userId,
    username: data.username,
    officeId: positiveId(data.officeId) ? data.officeId : null,
    officeName: nonempty(data.officeName) ? data.officeName : null,
    permissions: Object.freeze([...data.permissions]),
    roles: Object.freeze(
      data.roles.map((role) => Object.freeze({ id: role.id as number, name: role.name as string })),
    ),
    clients: Object.freeze([...((data.clients as number[] | null | undefined) ?? [])]),
  });
}

function accessKey(value: unknown): string {
  if (!nonempty(value) || value.length > 2048 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new AuthenticationError("malformed");
  }

  try {
    // The plugin uses base64(raw access token), not base64(username:password).
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(atob(value))) throw new Error();
  } catch {
    throw new AuthenticationError("malformed");
  }

  return value;
}

export function createAuthenticationClient({
  configuration = getSelfServiceConfig,
  transport = fetch,
  timeoutMs = 15_000,
  now = Date.now,
  retry,
}: {
  configuration?: () => Promise<SelfServiceConfig>;
  transport?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Test seam: the retry policy and what it waits with. */
  retry?: { policy?: Partial<RetryPolicy>; env?: Partial<RetryEnv> };
} = {}) {
  type Answer = {
    status: number;
    ok: boolean;
    data: unknown;
    retryAfter: string | null;
  };

  /** One try. */
  async function attempt(
    config: SelfServiceConfig,
    resource: string,
    body: unknown,
    key?: string,
    signal?: AbortSignal,
    method: CustomerMethod = "POST",
    query?: Record<string, string | number>,
    stepUpToken?: string,
  ): Promise<Answer> {
    const controller = new AbortController();
    let timedOut = false;

    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });

    if (signal?.aborted) cancel();

    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);

    try {
      if (controller.signal.aborted) {
        throw new AuthenticationError("cancelled");
      }

      const url = buildSelfServiceUrl(config, resource);

      for (const [name, value] of Object.entries(query ?? {})) {
        url.searchParams.set(name, String(value));
      }

      const response = await transport(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Fineract-Platform-TenantId": config.tenantId,
          ...(key ? { Authorization: `Basic ${key}` } : {}),
          ...(key && stepUpToken ? { "X-Step-Up-Token": stepUpToken } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });

      let data: unknown;

      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (controller.signal.aborted) {
        throw new AuthenticationError(timedOut ? "timeout" : "cancelled");
      }

      return {
        status: response.status,
        ok: response.ok,
        data,
        retryAfter: response.headers?.get("Retry-After") ?? null,
      };
    } catch (error) {
      if (error instanceof SelfServiceConfigError) throw error;

      if (controller.signal.aborted) {
        throw new AuthenticationError(timedOut ? "timeout" : "cancelled");
      }

      if (error instanceof AuthenticationError) throw error;

      throw new AuthenticationError(
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "network",
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * The request, counted as in flight for the indicator of the app. A read is repeated when the
   * network fails or the service says it is restarting; a POST (login, logout, every write) never
   * is: it may have run on the server.
   */
  function request(
    config: SelfServiceConfig,
    resource: string,
    body: unknown,
    key?: string,
    signal?: AbortSignal,
    method: CustomerMethod = "POST",
    query?: Record<string, string | number>,
    stepUpToken?: string,
  ): Promise<{ status: number; ok: boolean; data: unknown }> {
    return trackRequest((handle) =>
      withRetry(() => attempt(config, resource, body, key, signal, method, query, stepUpToken), {
        idempotent: method === "GET",
        transientError: (error) =>
          error instanceof AuthenticationError &&
          (error.code === "network" || error.code === "timeout" || error.code === "offline"),
        transientResult: (result) => transientStatus(result.status, result.retryAfter),
        signal,
        policy: retry?.policy,
        env: retry?.env,
        onRetry: () => handle.retrying(),
      }).catch((error) => {
        if (!(error instanceof AuthenticationError) && signal?.aborted) {
          throw new AuthenticationError("cancelled");
        }
        throw error;
      }),
    );
  }

  return {
    async login(
      username: string,
      password: string,
      signal?: AbortSignal,
    ): Promise<CustomerSession> {
      if (!username.trim() || !password.trim()) {
        throw new AuthenticationError("invalidCredentials");
      }

      let config: SelfServiceConfig;

      try {
        config = Object.freeze({ ...(await configuration()) });
      } catch {
        throw new AuthenticationError("configuration");
      }

      const { ok, status, data } = await request(
        config,
        "authentication",
        { username, password },
        undefined,
        signal,
      );

      if (status === 401) throw new AuthenticationError("invalidCredentials");

      if (ok || status === 403) {
        if (object(data) && data.shouldRenewPassword === true) {
          throw new AuthenticationError("passwordRenewal");
        }

        if (object(data) && data.isTwoFactorAuthenticationRequired === true) {
          throw new AuthenticationError("additional");
        }
      }

      if (status === 403) throw new AuthenticationError("denied");
      if (!ok) throw new AuthenticationError("server");
      if (!object(data)) throw new AuthenticationError("malformed");
      if (data.authenticated === false) throw new AuthenticationError("pending");

      if (
        data.authenticated !== true ||
        data.shouldRenewPassword !== false ||
        data.isTwoFactorAuthenticationRequired !== false
      ) {
        throw new AuthenticationError("malformed");
      }

      const identity = parseIdentity(data);
      let key: string | null = accessKey(data.base64EncodedAuthenticationKey);
      let closing: Promise<boolean> | undefined;
      const expiresAt = now() + 15 * 60_000;
      const lifetime = new AbortController();

      return Object.freeze({
        identity,
        expiresAt,

        async request(resource: string, options: CustomerRequest) {
          if (!key || now() >= expiresAt) {
            key = null;
            lifetime.abort();
            throw new AuthenticationError("expired");
          }

          const response = await request(
            config,
            resource,
            options.body,
            key,
            options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal,
            options.method,
            options.query,
            options.stepUpToken,
          );

          if (response.status === 401) {
            key = null;
            lifetime.abort();
          }

          if (now() >= expiresAt) {
            key = null;
            lifetime.abort();
            throw new AuthenticationError("expired");
          }

          return response;
        },

        async download(resource: string, options: CustomerRequest) {
          if (!key || now() >= expiresAt) {
            key = null;
            lifetime.abort();
            throw new AuthenticationError("expired");
          }

          if (options.method !== "GET") {
            throw new AuthenticationError("denied");
          }

          return trackRequest(async () => {
            const controller = new AbortController();
            const signal = options.signal
              ? AbortSignal.any([options.signal, lifetime.signal, controller.signal])
              : AbortSignal.any([lifetime.signal, controller.signal]);

            let timedOut = false;

            const timer = setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs);

            try {
              const url = buildSelfServiceUrl(config, resource);

              for (const [name, value] of Object.entries(options.query ?? {})) {
                url.searchParams.set(name, String(value));
              }

              const response = await transport(url, {
                method: "GET",
                headers: {
                  Accept: "*/*",
                  "Fineract-Platform-TenantId": config.tenantId,
                  Authorization: `Basic ${key}`,
                },
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
                referrerPolicy: "no-referrer",
                signal,
              });

              // Read the body before a 401 ends the session: ending it aborts this request's
              // signal, and the body could no longer be read.
              const blob = await response.blob();

              if (response.status === 401) {
                key = null;
                lifetime.abort();
              }

              if (now() >= expiresAt) {
                key = null;
                lifetime.abort();
                throw new AuthenticationError("expired");
              }

              return {
                status: response.status,
                ok: response.ok,
                blob,
                contentType: response.headers.get("Content-Type") ?? "",
              };
            } catch (error) {
              if (error instanceof SelfServiceConfigError) throw error;

              if (error instanceof AuthenticationError) throw error;

              if (signal.aborted) {
                throw new AuthenticationError(timedOut ? "timeout" : "cancelled");
              }

              throw new AuthenticationError(
                typeof navigator !== "undefined" && navigator.onLine === false
                  ? "offline"
                  : "network",
              );
            } finally {
              clearTimeout(timer);
            }
          });
        },

        logout() {
          if (closing) return closing;

          const currentKey = key;
          key = null;
          lifetime.abort();

          closing = (async () => {
            if (!currentKey) return false;

            try {
              const response = await request(config, "authentication/logout", {}, currentKey);
              return (
                response.ok &&
                object(response.data) &&
                response.data.status === "success"
              );
            } catch {
              return false;
            }
          })();

          return closing;
        },
      });
    },
  };
}

export const customerAuthentication = createAuthenticationClient();
