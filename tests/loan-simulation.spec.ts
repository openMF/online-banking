import { expect, test, type Page, type Route } from "@playwright/test";
import { scheduleFor, simulationProducts } from "./fixtures/loanSimulation";

// US-E05-03 (MX-472): the public loan simulator on the landing page, against a faked bank. Nobody
// signs in: the requests carry the tenant and nothing else.
const bank = "mx472-bank.invalid";
const baseUrl = `https://${bank}/fineract-provider/api/v1/self`;
type Seen = { url: URL; method: string; headers: Record<string, string>; body: unknown };
type Answer = [status: number, data: unknown];
type State = {
  list: Seen[];
  calculations: Seen[];
  /** The statuses of the next list reads, 200 once they run out. */
  listStatuses: number[];
  /** What the next calculation answers, a schedule for its values when unset. */
  calculation?: (body: Record<string, number>) => Answer;
  /** The statuses of the next reads of the runtime configuration, 200 once they run out. */
  configStatuses: number[];
  configReads: number;
};

async function configure(page: Page, options: Partial<State> & { configured?: boolean } = {}) {
  const state: State = {
    list: [],
    calculations: [],
    listStatuses: [],
    configStatuses: [],
    configReads: 0,
    ...options,
  };
  const fulfill = (route: Route, data: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
  await page.route("**/runtime-config.json", (route) => {
    state.configReads += 1;
    const status = state.configStatuses.shift() ?? 200;
    if (status !== 200) return fulfill(route, { error: "restarting" }, status);
    return fulfill(
      route,
      options.configured === false ? null : { baseUrl, tenantId: "mx472-synthetic" },
    );
  });
  // A cookie of the bank must never travel with the simulator's requests.
  await page
    .context()
    .addCookies([{ name: "JSESSIONID", value: "synthetic-session", domain: bank, path: "/" }]);
  await page.route(`${baseUrl}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.split("/self/")[1];
    const seen: Seen = {
      url,
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postDataJSON(),
    };
    if (path === "loans/simulate/products") {
      state.list.push(seen);
      const status = state.listStatuses.shift() ?? 200;
      if (status !== 200)
        return fulfill(route, { developerMessage: "SECRET_INTERNAL_STACK" }, status);
      return fulfill(route, simulationProducts());
    }
    if (path === "loans/simulate") {
      state.calculations.push(seen);
      const body = seen.body as Record<string, number>;
      const [status, data] = state.calculation?.(body) ?? [200, scheduleFor(body as never)];
      return fulfill(route, data, status);
    }
    throw new Error(`Unexpected mocked request: ${request.method()} ${path}`);
  });
  return state;
}
const credit = (page: Page) =>
  page
    .locator(".product-switcher")
    .getByRole("button", { name: "Mi crédito", exact: true })
    .click();
const entry = (page: Page) => page.getByRole("button", { name: "Simular con créditos reales" });
const dialog = (page: Page) => page.getByRole("dialog");
async function openSimulator(page: Page) {
  await page.goto("/");
  await credit(page);
  await entry(page).click();
  await expect(
    dialog(page).getByRole("heading", { level: 3, name: "Simulador de crédito" }),
  ).toBeVisible();
}
async function simulate(page: Page, loan: string, amount?: string, payments?: string) {
  await dialog(page).getByLabel("Producto de préstamo").selectOption({ label: loan });
  if (amount !== undefined)
    await dialog(page)
      .getByLabel(/^Monto \(/)
      .fill(amount);
  if (payments !== undefined) await dialog(page).getByLabel("Número de pagos").fill(payments);
  await dialog(page).getByRole("button", { name: "Simular", exact: true }).click();
}
const result = (page: Page) => page.locator(".loan-simulation-result");

test("a site without a bank keeps the illustrative calculator only, and asks nothing", async ({
  page,
}) => {
  const state = await configure(page, { configured: false });
  await page.goto("/");
  await credit(page);
  await expect(page.getByText("Dale forma a ese gran proyecto.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Consultar condiciones reales/ })).toBeVisible();
  await expect(entry(page)).toHaveCount(0);
  expect(state.list).toHaveLength(0);
});

test("a configuration that could not be read while the page loaded is read again for the button", async ({
  page,
}) => {
  // The service restarts as the page loads: the loader tries three times, then gives up.
  const state = await configure(page, { configStatuses: [503, 503, 503] });
  const gaveUp = page.waitForEvent("console", (message) =>
    message.text().startsWith("[Self Service]"),
  );
  await page.goto("/");
  await gaveUp;
  expect(state.configReads).toBe(3);
  // Showing the credit preview reads it again, and this time it works.
  await credit(page);
  await expect(entry(page)).toBeVisible();
  expect(state.configReads).toBe(4);
});

test("a site without a bank reads its configuration only once", async ({ page }) => {
  const state = await configure(page, { configured: false });
  const known = page.waitForEvent("console", (message) =>
    message.text().startsWith("[Self Service]"),
  );
  await page.goto("/");
  await known;
  await credit(page);
  await page.locator(".product-switcher").getByRole("button", { name: "Mi cuenta" }).click();
  await credit(page);
  await expect(page.getByText("Dale forma a ese gran proyecto.")).toBeVisible();
  // A configuration that is not there stays not there: showing products asks nothing again.
  expect(state.configReads).toBe(1);
  await expect(entry(page)).toHaveCount(0);
});

test("simulates a loan with the tenant only, and shows its schedule", async ({ page }) => {
  const state = await configure(page);
  await openSimulator(page);
  await simulate(page, "Synthetic monthly loan", "12,000", "6");
  await expect(result(page).getByRole("heading", { name: "Tu simulación" })).toBeFocused();
  await expect(result(page).locator("tbody tr")).toHaveCount(6);
  await expect(result(page).locator("dl")).toContainText("Monto del crédito12,000.00 MXN");
  await expect(
    result(page).getByRole("region", { name: "Calendario de pagos (MXN)" }),
  ).toBeVisible();

  expect(state.list.length).toBeGreaterThanOrEqual(1);
  expect(state.calculations).toHaveLength(1);
  for (const seen of [...state.list, ...state.calculations]) {
    expect(seen.headers["fineract-platform-tenantid"]).toBe("mx472-synthetic");
    expect(seen.headers).not.toHaveProperty("authorization");
    expect(seen.headers).not.toHaveProperty("cookie");
  }
  expect(state.list[0].method).toBe("GET");
  const [calculation] = state.calculations;
  expect(calculation.method).toBe("POST");
  expect(calculation.url.pathname.endsWith("/self/loans/simulate")).toBe(true);
  expect([...calculation.url.searchParams]).toEqual([["command", "calculateLoanSchedule"]]);
  const body = calculation.body as Record<string, unknown>;
  expect(body).toEqual({
    productId: 21,
    principal: 12000,
    loanTermFrequency: 6,
    loanTermFrequencyType: 2,
    numberOfRepayments: 6,
    repaymentEvery: 1,
    repaymentFrequencyType: 2,
    interestRatePerPeriod: 18,
    interestRateFrequencyType: 3,
    amortizationType: 1,
    interestType: 0,
    interestCalculationPeriodType: 1,
    transactionProcessingStrategyCode: "mifos-standard-strategy",
    expectedDisbursementDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    submittedOnDate: body.expectedDisbursementDate,
    dateFormat: "yyyy-MM-dd",
    locale: "en",
    loanType: "individual",
  });
  // Today, in the visitor's own day.
  expect(body.expectedDisbursementDate).toBe(
    await page.evaluate(() => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    }),
  );
});

test("puts a value the bank refused on its field, and reads the list again when a loan is gone", async ({
  page,
}) => {
  const state = await configure(page, {
    calculation: () => [
      400,
      {
        developerMessage: "SECRET_INTERNAL_STACK",
        errors: [{ parameterName: "numberOfRepayments" }],
      },
    ],
  });
  await openSimulator(page);
  await simulate(page, "Synthetic monthly loan");
  const payments = dialog(page).getByLabel("Número de pagos");
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "El banco no aceptó estos datos. Revisa el monto y el número de pagos.",
  );
  await expect(payments).toHaveAttribute("aria-invalid", "true");
  await expect(payments).toBeFocused();

  state.calculation = () => [404, { developerMessage: "SECRET_INTERNAL_STACK" }];
  await dialog(page).getByRole("button", { name: "Simular", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toHaveText("Este crédito ya no está disponible.");
  await expect(dialog(page).getByLabel("Producto de préstamo")).toBeFocused();
  await expect(dialog(page).getByLabel("Producto de préstamo")).toHaveValue("");
  await expect.poll(() => state.list.length).toBe(2);
  await expect(dialog(page)).not.toContainText("SECRET");
});

test("a list that stays down is tried a few times, then explained in plain words", async ({
  page,
}) => {
  const state = await configure(page, { listStatuses: [503, 503, 503] });
  await openSimulator(page);
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "No pudimos consultar los créditos. Intenta de nuevo.",
  );
  expect(state.list).toHaveLength(3);
  await expect(dialog(page)).not.toContainText("SECRET");
  await dialog(page).getByRole("button", { name: "Reintentar" }).click();
  await expect(dialog(page).getByLabel("Producto de préstamo")).toBeVisible();
  expect(state.list).toHaveLength(4);
});

test("from the result, the sign-in opens, and Escape gives the focus back to the landing", async ({
  page,
}) => {
  await configure(page);
  await openSimulator(page);
  await simulate(page, "Synthetic fixed loan");
  await result(page).getByRole("button", { name: "Inicia sesión para solicitarlo" }).click();
  await expect(
    dialog(page).getByRole("heading", { name: "Inicia sesión con tu institución." }),
  ).toBeVisible();
  await expect(page.locator(".loan-simulator")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(entry(page)).toBeFocused();
});

test("fits a phone: the page never scrolls sideways, only the schedule does", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await configure(page);
  await openSimulator(page);
  await simulate(page, "Synthetic fortnightly loan", "250,000.50", "36");
  await expect(result(page).locator("tbody tr")).toHaveCount(36);
  const sizes = await page.evaluate(() => {
    const dialog = document.querySelector("dialog")!;
    const region = document.querySelector<HTMLElement>(".loan-schedule-scroll")!;
    return {
      page: document.documentElement.scrollWidth - window.innerWidth,
      dialog: dialog.scrollWidth - dialog.clientWidth,
      region: region.scrollWidth - region.clientWidth,
    };
  });
  expect(sizes.page).toBeLessThanOrEqual(0);
  expect(sizes.dialog).toBeLessThanOrEqual(0);
  expect(sizes.region).toBeGreaterThan(0);
  // The keyboard can scroll it.
  const region = result(page).getByRole("region", { name: "Calendario de pagos (KES)" });
  await region.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
});
