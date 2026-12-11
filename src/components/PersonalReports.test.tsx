import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AuthenticationError, type CustomerSession } from "../lib/authentication/client";
import { PersonalReports } from "./PersonalReports";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(
  overrides: {
    request?: CustomerSession["request"];
    download?: NonNullable<CustomerSession["download"]>;
  } = {},
) {
  const request =
    overrides.request ??
    vi.fn<CustomerSession["request"]>(async (path) => {
      if (path === "runreports") return { status: 200, ok: true, data: ["Statement"] };
      if (path === "runreports/Statement/parameters") return { status: 200, ok: true, data: [] };
      return { status: 200, ok: true, data: {} };
    });
  const download =
    overrides.download ??
    vi.fn<NonNullable<CustomerSession["download"]>>(async () => ({
      status: 200,
      ok: true,
      blob: new Blob(["a,b"], { type: "text/csv" }),
      contentType: "text/csv",
    }));
  const session = {
    identity: { userId: 1 },
    expiresAt: Date.now() + 900000,
    request,
    download,
    logout: vi.fn(),
  } as unknown as CustomerSession;
  const onExpired = vi.fn();
  render(<PersonalReports session={session} onExpired={onExpired} onClose={vi.fn()} />);
  return { request, download, onExpired, user: userEvent.setup() };
}

it("ends the session when loading a report's parameters is refused with 401", async () => {
  const request = vi.fn<CustomerSession["request"]>(async (path) =>
    path === "runreports"
      ? { status: 200, ok: true, data: ["Statement"] }
      : { status: 401, ok: false, data: {} },
  );
  const session = {
    identity: { userId: 1 },
    expiresAt: Date.now() + 900000,
    request,
    logout: vi.fn(),
  } as unknown as CustomerSession;
  const onExpired = vi.fn();
  render(<PersonalReports session={session} onExpired={onExpired} onClose={vi.fn()} />);

  await userEvent.setup().click(await screen.findByRole("button", { name: /Statement/ }));

  await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
  expect(request).toHaveBeenCalledWith(
    "runreports/Statement/parameters",
    expect.objectContaining({ method: "GET" }),
  );
});

it("ends the session when downloading a report fails because the session expired", async () => {
  const download = vi
    .fn<NonNullable<CustomerSession["download"]>>()
    .mockRejectedValue(new AuthenticationError("expired"));
  const { onExpired, user } = setup({ download });

  await user.click(await screen.findByRole("button", { name: /Statement/ }));
  await user.click(await screen.findByRole("button", { name: "CSV" }));

  await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
});

it("shows an error without ending the session for non-expiry download failures", async () => {
  const download = vi
    .fn<NonNullable<CustomerSession["download"]>>()
    .mockRejectedValue(new AuthenticationError("network"));
  const { onExpired, user } = setup({ download });

  await user.click(await screen.findByRole("button", { name: /Statement/ }));
  await user.click(await screen.findByRole("button", { name: "PDF" }));

  expect((await screen.findByRole("alert")).textContent).toBe("network");
  expect(onExpired).not.toHaveBeenCalled();
});

it("downloads a report successfully without ending the session", async () => {
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const { download, onExpired, user } = setup();

  await user.click(await screen.findByRole("button", { name: /Statement/ }));
  await user.click(await screen.findByRole("button", { name: "PDF" }));

  await waitFor(() =>
    expect(download).toHaveBeenCalledWith(
      "runreports/Statement",
      expect.objectContaining({
        method: "GET",
        query: { exportPDF: "true", "output-type": "PDF" },
      }),
    ),
  );
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(anchorClick).toHaveBeenCalledTimes(1);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:synthetic");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onExpired).not.toHaveBeenCalled();
});
