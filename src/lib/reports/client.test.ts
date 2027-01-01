import { expect, it, vi } from "vitest";
import { AuthenticationError, type CustomerSession } from "../authentication/client";
import { buildSelfServiceUrl, SelfServiceConfigError } from "../self-service-config";
import { createReportsClient, ReportsError } from "./client";

const config = {
  baseUrl: "https://bank.invalid/fineract-provider/api/v1/self",
  tenantId: "synthetic-tenant",
};

function setup(data: unknown = ["ClientSummary"]) {
  const request = vi
    .fn<CustomerSession["request"]>()
    .mockResolvedValue({ status: 200, ok: true, data });
  const download = vi
    .fn<NonNullable<CustomerSession["download"]>>()
    .mockResolvedValue({ status: 200, ok: true, blob: new Blob(["a,b"]), contentType: "text/csv" });
  const session = {
    identity: { userId: 1 },
    expiresAt: Date.now() + 900000,
    request,
    download,
    logout: vi.fn(),
  } as unknown as CustomerSession;
  return { client: createReportsClient(session), request, download };
}

it("requests the self-service report resources as relative paths the session accepts", async () => {
  const { client, request, download } = setup();
  await client.list();
  await client.parameters("ClientSummary");
  await client.run("ClientSummary", { R_clientId: "81" });
  await client.download("ClientSummary", { R_clientId: "81" }, "CSV");

  const paths = [...request.mock.calls, ...download.mock.calls].map(([path]) => path);
  expect(paths).toEqual([
    "runreports",
    "runreports/ClientSummary/parameters",
    "runreports/ClientSummary",
    "runreports/ClientSummary",
  ]);
  for (const path of paths) {
    expect(String(buildSelfServiceUrl(config, path))).toBe(`${config.baseUrl}/${path}`);
  }
});

it("encodes multi-word and punctuated Fineract report names into valid self-service URLs", async () => {
  const { client, request, download } = setup();
  for (const reportName of ["Client Listing", "Active Loans - Summary (v1.2)"]) {
    await client.parameters(reportName);
    await client.run(reportName, { R_clientId: "81" });
    await client.download(reportName, { R_clientId: "81" }, "CSV");
  }

  const paths = [...request.mock.calls, ...download.mock.calls].map(([path]) => path);
  expect(paths).toEqual([
    "runreports/Client%20Listing/parameters",
    "runreports/Client%20Listing",
    "runreports/Active%20Loans%20-%20Summary%20(v1.2)/parameters",
    "runreports/Active%20Loans%20-%20Summary%20(v1.2)",
    "runreports/Client%20Listing",
    "runreports/Active%20Loans%20-%20Summary%20(v1.2)",
  ]);
  for (const path of paths) {
    expect(String(buildSelfServiceUrl(config, path))).toBe(`${config.baseUrl}/${path}`);
  }
});

it("reports an ended session as a 401, so the screen can end it too", async () => {
  const { client, request } = setup();
  request.mockRejectedValue(new AuthenticationError("expired"));
  await expect(client.list()).rejects.toMatchObject({ status: 401 });
});

it("returns the downloaded blob on success", async () => {
  const { client, download } = setup();
  const blob = new Blob(["pdf-content"], { type: "application/pdf" });
  download.mockResolvedValue({
    status: 200,
    ok: true,
    blob,
    contentType: "application/pdf",
  });

  const result = await client.download("ClientSummary", { R_clientId: "81" }, "PDF");

  expect(result).toBe(blob);
  expect(download).toHaveBeenCalledWith(
    "runreports/ClientSummary",
    expect.objectContaining({
      method: "GET",
      query: { R_clientId: "81", exportPDF: "true", "output-type": "PDF" },
    }),
  );
});

it("reports an ended session during download as a 401, so the screen can end it too", async () => {
  const { client, download } = setup();
  download.mockRejectedValue(new AuthenticationError("expired"));

  const error = await client.download("ClientSummary", {}, "CSV").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ReportsError);
  expect(error).toMatchObject({ message: "Your session has ended.", status: 401 });
});

it("wraps other download failures as ReportsError", async () => {
  const { client, download } = setup();
  download.mockRejectedValueOnce(new AuthenticationError("network"));

  const networkError = await client.download("ClientSummary", {}, "PDF").catch((e: unknown) => e);
  expect(networkError).toBeInstanceOf(ReportsError);
  expect(networkError).toMatchObject({ message: "network", status: undefined });

  download.mockResolvedValueOnce({
    status: 500,
    ok: false,
    blob: new Blob(),
    contentType: "application/json",
  });

  const httpError = await client.download("ClientSummary", {}, "CSV").catch((e: unknown) => e);
  expect(httpError).toBeInstanceOf(ReportsError);
  expect(httpError).toMatchObject({ message: "Report download failed (500).", status: 500 });
});

it("masks SelfServiceConfigError details behind the caller fallback message", async () => {
  const { client, request, download } = setup();
  request.mockRejectedValueOnce(new SelfServiceConfigError("Internal endpoint config detail."));
  download.mockRejectedValueOnce(new SelfServiceConfigError("Internal endpoint config detail."));

  const listError = await client.list().catch((e: unknown) => e);
  expect(listError).toBeInstanceOf(ReportsError);
  expect(listError).toMatchObject({ message: "Unable to load reports.", status: undefined });

  const downloadError = await client.download("ClientSummary", {}, "PDF").catch((e: unknown) => e);
  expect(downloadError).toBeInstanceOf(ReportsError);
  expect(downloadError).toMatchObject({ message: "Download failed.", status: undefined });
});
