import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfServiceConfigError } from "../self-service-config";
import { createAuthenticationClient } from "./client";

const config = {
  baseUrl: "https://bank.invalid/fineract-provider/api/v1/self",
  tenantId: "synthetic-tenant",
};
const key = btoa("00000000-0000-4000-8000-000000000001");
const success = () => ({
  authenticated: true,
  username: "server-identity",
  userId: 42,
  officeId: 5,
  officeName: "CENTRAL",
  base64EncodedAuthenticationKey: key,
  refreshToken: "discard-this-refresh-secret",
  roles: [{ id: 3, name: "Customer", description: "unnecessary" }],
  permissions: ["READ_CLIENT"],
  clients: [81],
  shouldRenewPassword: false,
  isTwoFactorAuthenticationRequired: false,
});
function fake(data: unknown = success(), status = 200) {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(data), { status }));
  const configuration = vi.fn(async () => config);
  return {
    transport,
    configuration,
    client: createAuthenticationClient({ configuration, transport }),
  };
}
afterEach(() => vi.useRealTimers());

describe("customer authentication", () => {
  it("awaits runtime configuration and sends JSON credentials with the configured URL and tenant", async () => {
    let resolve!: (value: typeof config) => void;
    const configuration = vi.fn(
      () =>
        new Promise<typeof config>((done) => {
          resolve = done;
        }),
    );
    const { transport } = fake();
    const login = createAuthenticationClient({ configuration, transport, now: () => 100 }).login(
      "synthetic-user",
      "synthetic-pass",
    );
    expect(transport).not.toHaveBeenCalled();
    resolve(config);
    const session = await login;
    expect(String(transport.mock.calls[0][0])).toBe(`${config.baseUrl}/authentication`);
    expect(transport.mock.calls[0][1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ username: "synthetic-user", password: "synthetic-pass" }),
      headers: {
        "Content-Type": "application/json",
        "Fineract-Platform-TenantId": config.tenantId,
      },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    expect(transport.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
    expect(session.identity).toEqual({
      username: "server-identity",
      userId: 42,
      officeId: 5,
      officeName: "CENTRAL",
      roles: [{ id: 3, name: "Customer" }],
      permissions: ["READ_CLIENT"],
      clients: [81],
    });
    expect(session.expiresAt).toBe(900100);
    expect(JSON.stringify(session)).not.toMatch(/discard-this|base64|synthetic-pass|accessKey/);
    expect(Object.isFrozen(session.identity.permissions)).toBe(true);
  });

  it("accepts a login response without officeName/officeId and sets them to null", async () => {
    const data = success();
    delete (data as Record<string, unknown>).officeName;
    delete (data as Record<string, unknown>).officeId;
    const session = await fake(data).client.login("user", "pass");
    expect(session.identity.officeName).toBeNull();
    expect(session.identity.officeId).toBeNull();
  });

  it.each([
    [401, "invalidCredentials"],
    [403, "denied"],
    [500, "server"],
    [429, "server"],
  ])("rejects HTTP %s with a safe error", async (status, code) => {
    const { client } = fake(
      { developerMessage: "SECRET stack trace password token" },
      status as number,
    );
    await expect(client.login("user", "pass")).rejects.toMatchObject({ code, message: code });
  });

  it("rejects HTTP 200 authenticated=false even with a token and onboarding identity", async () => {
    const { client } = fake({
      ...success(),
      authenticated: false,
      onboarding: { onboardingComplete: false },
    });
    await expect(client.login("user", "pass")).rejects.toMatchObject({ code: "pending" });
  });

  it.each([
    null,
    {},
    [],
    "success",
    { ...success(), authenticated: "true" },
    { ...success(), userId: null },
    { ...success(), userId: -1 },
    { ...success(), username: "" },
    { ...success(), permissions: [1] },
    { ...success(), permissions: undefined },
    { ...success(), roles: [{}] },
    { ...success(), clients: ["81"] },
    { ...success(), base64EncodedAuthenticationKey: "bad\r\nheader" },
    { ...success(), base64EncodedAuthenticationKey: btoa("username:password") },
    { ...success(), base64EncodedAuthenticationKey: "" },
    { ...success(), shouldRenewPassword: undefined },
    { ...success(), isTwoFactorAuthenticationRequired: undefined },
    { ...success(), isTwoFactorAuthenticationRequired: "false" },
  ])("rejects malformed response %#", async (data) => {
    await expect(fake(data).client.login("user", "pass")).rejects.toMatchObject({
      code: "malformed",
    });
  });

  it.each([200, 403])(
    "blocks password renewal and additional authentication on HTTP %s",
    async (status) => {
      await expect(
        fake({ ...success(), shouldRenewPassword: true }, status).client.login("user", "pass"),
      ).rejects.toMatchObject({ code: "passwordRenewal" });
      await expect(
        fake({ ...success(), isTwoFactorAuthenticationRequired: true }, status).client.login(
          "user",
          "pass",
        ),
      ).rejects.toMatchObject({ code: "additional" });
    },
  );

  it("rejects HTML/invalid JSON instead of granting access", async () => {
    const { client, transport } = fake();
    transport.mockResolvedValue(new Response("<html>private error</html>"));
    await expect(client.login("user", "pass")).rejects.toMatchObject({ code: "malformed" });
  });

  it("maps network failures without exposing their content", async () => {
    const { client, transport } = fake();
    transport.mockRejectedValue(new Error("SECRET offline detail"));
    await expect(client.login("user", "pass")).rejects.toMatchObject({
      code: "network",
      message: "network",
    });
  });

  it("bounds login and logout requests with a timeout", async () => {
    vi.useFakeTimers();
    const { transport, configuration } = fake();
    const client = createAuthenticationClient({ configuration, transport, timeoutMs: 50 });
    const session = await client.login("user", "pass");
    transport.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const assertion = expect(client.login("user", "pass")).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    const logout = session.logout();
    await vi.advanceTimersByTimeAsync(50);
    expect(await logout).toBe(false);
  });

  it("cancels an in-flight login and rejects a pre-aborted submission", async () => {
    const { transport, configuration } = fake();
    transport.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("abort")));
        }),
    );
    const controller = new AbortController();
    const client = createAuthenticationClient({ configuration, transport });
    const result = client.login("user", "pass", controller.signal);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: "cancelled" });
    await expect(client.login("user", "pass", controller.signal)).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(["missing", "disabled", "invalid tenant"])(
    "makes no request if configuration is %s",
    async () => {
      const { transport } = fake();
      const client = createAuthenticationClient({
        configuration: async () => {
          throw new Error("config details");
        },
        transport,
      });
      await expect(client.login("user", "pass")).rejects.toMatchObject({ code: "configuration" });
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it("rejects blank credentials before contacting the backend", async () => {
    const { client, transport } = fake();
    await expect(client.login(" ", "pass")).rejects.toMatchObject({ code: "invalidCredentials" });
    await expect(client.login("user", " ")).rejects.toMatchObject({ code: "invalidCredentials" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("uses the verified Basic token convention for logout and does not retain/refresh tokens", async () => {
    const { client, transport } = fake();
    const session = await client.login("user", "pass");
    transport.mockResolvedValue(new Response(JSON.stringify({ status: "success" })));
    const first = session.logout();
    expect(session.logout()).toBe(first);
    expect(await first).toBe(true);
    expect(String(transport.mock.calls[1][0])).toBe(`${config.baseUrl}/authentication/logout`);
    expect(transport.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: `Basic ${key}`, "Fineract-Platform-TenantId": config.tenantId },
      body: "{}",
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("reports unconfirmed server logout on failure", async () => {
    const { client, transport } = fake();
    const session = await client.login("user", "pass");
    transport.mockRejectedValue(new Error("offline"));
    expect(await session.logout()).toBe(false);
    expect(await session.logout()).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("never logs credentials, tokens or backend response bodies", async () => {
    const spies = ["log", "warn", "error", "debug", "info"].map((name) =>
      vi.spyOn(console, name as "log"),
    );
    await fake().client.login("secret-user", "secret-password");
    await expect(
      fake({ developerMessage: "secret-response" }, 500).client.login("user", "pass"),
    ).rejects.toThrow();
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });
});

it("pins protected GET and POST requests to the login tenant and private credential", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  transport.mockResolvedValue(new Response(JSON.stringify({ productOptions: [] })));
  await session.request("savingsaccounts/template", {
    method: "GET",
    query: { clientId: 81, productId: 15 },
  });
  expect(String(transport.mock.calls[1][0])).toBe(
    `${config.baseUrl}/savingsaccounts/template?clientId=81&productId=15`,
  );
  expect(transport.mock.calls[1][1]).toMatchObject({
    method: "GET",
    headers: { Authorization: `Basic ${key}`, "Fineract-Platform-TenantId": config.tenantId },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  expect(transport.mock.calls[1][1]?.body).toBeUndefined();
  await session.request("savingsaccounts", {
    method: "POST",
    body: { clientId: 81, productId: 15 },
  });
  expect(transport.mock.calls[2][1]).toMatchObject({
    method: "POST",
    body: JSON.stringify({ clientId: 81, productId: 15 }),
  });
});

it("sends PUT and DELETE, and the step-up token as the only extra header", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  transport.mockResolvedValue(new Response(JSON.stringify({ changes: {} })));

  await session.request("user", {
    method: "PUT",
    body: { password: "x", repeatPassword: "x" },
    stepUpToken: "ONE-TIME",
  });
  await session.request("stepup/totp", { method: "DELETE" });
  await session.request("stepup/totp", { method: "DELETE", stepUpToken: "T2" });

  expect(transport.mock.calls[1][1]).toMatchObject({
    method: "PUT",
    headers: {
      Authorization: `Basic ${key}`,
      "Fineract-Platform-TenantId": config.tenantId,
      "X-Step-Up-Token": "ONE-TIME",
    },
  });
  expect(transport.mock.calls[2][1]?.method).toBe("DELETE");
  expect(
    (transport.mock.calls[2][1]?.headers as Record<string, string>)["X-Step-Up-Token"],
  ).toBeUndefined();
  expect(
    (transport.mock.calls[3][1]?.headers as Record<string, string>)["X-Step-Up-Token"],
  ).toBe("T2");
});

it("never sends the step-up token without the credential of a live session", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  await session.logout();
  const count = transport.mock.calls.length;

  await expect(
    session.request("user", { method: "PUT", body: {}, stepUpToken: "ONE-TIME" }),
  ).rejects.toMatchObject({ code: "expired" });

  expect(transport.mock.calls).toHaveLength(count);
});

it.each(["expiry", "logout", "401"])(
  "invalidates the protected request capability after %s",
  async (scenario) => {
    let now = 100;
    const { transport, configuration } = fake();
    const session = await createAuthenticationClient({
      transport,
      configuration,
      now: () => now,
    }).login("user", "pass");
    if (scenario === "expiry") now = session.expiresAt;
    if (scenario === "logout") await session.logout();
    if (scenario === "401") {
      transport.mockResolvedValue(new Response("{}", { status: 401 }));
      await session.request("savingsaccounts/template", { method: "GET" });
    }
    const count = transport.mock.calls.length;
    await expect(
      session.request("savingsaccounts", { method: "POST", body: {} }),
    ).rejects.toMatchObject({ code: "expired" });
    expect(transport.mock.calls.length).toBe(count);
  },
);

it("answers a download refused with 401 as a 401, and ends the session", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  // Like fetch, the body can no longer be read once the request's signal is aborted.
  transport.mockImplementation(async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        init?.signal?.addEventListener("abort", () =>
          controller.error(new DOMException("Aborted", "AbortError")),
        );
        setTimeout(() => controller.close(), 0);
      },
    });
    return new Response(body, { status: 401 });
  });

  await expect(
    session.download!("runreports/ClientSummary", { method: "GET" }),
  ).resolves.toMatchObject({ status: 401, ok: false });
  await expect(session.request("runreports", { method: "GET" })).rejects.toMatchObject({
    code: "expired",
  });
});

it("bounds protected requests without retrying a timed-out POST", async () => {
  vi.useFakeTimers();
  const { transport, configuration } = fake();
  const session = await createAuthenticationClient({
    transport,
    configuration,
    timeoutMs: 50,
  }).login("user", "pass");
  transport.mockImplementation(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () =>
          reject(new Error("private transport details")),
        );
      }),
  );
  const assertion = expect(
    session.request("savingsaccounts", { method: "POST", body: {} }),
  ).rejects.toMatchObject({ code: "timeout", message: "timeout" });
  await vi.advanceTimersByTimeAsync(50);
  await assertion;
  expect(transport).toHaveBeenCalledTimes(2);
});

it("cancels protected in-flight requests when logout discards the credential", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  transport.mockImplementationOnce(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      }),
  );
  const assertion = expect(
    session.request("savingsaccounts/template", { method: "GET" }),
  ).rejects.toMatchObject({ code: "cancelled" });
  transport.mockResolvedValue(new Response(JSON.stringify({ status: "success" })));
  await session.logout();
  await assertion;
});

it("requests and downloads resources with safe percent-encoded path segments", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  transport.mockResolvedValueOnce(new Response(JSON.stringify([])));
  transport.mockResolvedValueOnce(new Response("id,name\n", { status: 200 }));

  await session.request("runreports/Client%20Listing/parameters", { method: "GET" });
  await session.download!("runreports/Client%20Listing", { method: "GET" });

  expect(String(transport.mock.calls[1][0])).toBe(
    `${config.baseUrl}/runreports/Client%20Listing/parameters`,
  );
  expect(String(transport.mock.calls[2][0])).toBe(`${config.baseUrl}/runreports/Client%20Listing`);
});

it("preserves SelfServiceConfigError instead of converting rejected resource paths into network or offline errors", async () => {
  const { client, transport } = fake();
  const session = await client.login("user", "pass");
  const count = transport.mock.calls.length;
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

  for (const resource of ["clients/%2e%2e", "clients/%2fsecret", "runreports/100%"]) {
    await expect(session.request(resource, { method: "GET" })).rejects.toBeInstanceOf(
      SelfServiceConfigError,
    );
    await expect(session.download!(resource, { method: "GET" })).rejects.toBeInstanceOf(
      SelfServiceConfigError,
    );
  }

  expect(transport).toHaveBeenCalledTimes(count);
});
