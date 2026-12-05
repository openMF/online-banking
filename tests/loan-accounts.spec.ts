import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { accounts } from "./fixtures/accounts";
import { loanAccounts, loanDelinquency } from "./fixtures/loanAccounts";
import { loanDetails, loanToday } from "./fixtures/loanDetails";
import { login } from "./fixtures/savings";

// US-E05-01 (MX-470): the loans of the signed-in customer on the home, and US-E05-02 (MX-471):
// the details of one of them, against a faked backend.
const baseUrl = "https://mx470-bank.invalid/fineract-provider/api/v1/self";
type Seen = { url: URL; headers: Record<string, string> };
type State = {
  loanLists: Seen[];
  loanReads: Seen[];
  /** The reads of one loan's details (MX-471). */
  detailReads: Seen[];
  /** While set, the loan list is answered with this status. */
  listStatus?: number;
  /** While set, the next payment of this loan is answered with a 500. */
  failingLoan?: number;
};

async function configure(page: Page, options: Partial<State> = {}): Promise<State> {
  const state: State = { loanLists: [], loanReads: [], detailReads: [], ...options };
  const fulfill = (route: Route, data: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
  await page.route("**/runtime-config.json", (route) =>
    fulfill(route, { baseUrl, tenantId: "mx470-synthetic" }),
  );
  await page.route(`${baseUrl}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.split("/self/")[1];
    if (path === "authentication") return fulfill(route, login);
    if (path === "authentication/logout") return fulfill(route, { status: "success" });
    if (path === `clients/${login.clients[0]}/accounts`) {
      if (url.searchParams.get("fields") !== "loanAccounts") return fulfill(route, accounts());
      state.loanLists.push({ url, headers: request.headers() });
      if (state.listStatus)
        return fulfill(route, { developerMessage: "SECRET_INTERNAL_STACK" }, state.listStatus);
      return fulfill(route, loanAccounts());
    }
    const loan = /^loans\/(\d+)$/.exec(path);
    // The details of one loan (MX-471): its schedule and transactions.
    if (loan && url.searchParams.has("associations")) {
      state.detailReads.push({ url, headers: request.headers() });
      return fulfill(route, loanDetails(Number(loan[1])));
    }
    if (loan) {
      expect(request.method()).toBe("GET");
      state.loanReads.push({ url, headers: request.headers() });
      if (Number(loan[1]) === state.failingLoan)
        return fulfill(route, { developerMessage: "SECRET_INTERNAL_STACK" }, 500);
      return fulfill(route, loanDelinquency(Number(loan[1])));
    }
    // The home reads other things the loans do not depend on.
    return fulfill(route, {});
  });
  return state;
}
async function signIn(page: Page, english = false) {
  await page.goto("/");
  if (english)
    await page
      .locator(".header-actions .locale-toggle")
      .getByRole("button", { name: "EN", exact: true })
      .click();
  await page
    .getByRole("button", { name: english ? "Online banking" : "Banca en línea", exact: true })
    .click();
  await page.getByLabel(english ? "Username" : "Usuario", { exact: true }).fill("synthetic");
  await page
    .getByLabel(english ? "Password" : "Contraseña", { exact: true })
    .fill("synthetic-pass");
  await page
    .getByRole("button", { name: english ? "Sign in" : "Iniciar sesión", exact: true })
    .click();
}
const section = (page: Page) => page.getByTestId("loan-accounts");
const rows = (page: Page) => section(page).locator("li.account-item");

test("lists the customer's loans with the session's credential, active ones first", async ({
  page,
}) => {
  const state = await configure(page);
  await signIn(page);
  await expect(section(page).getByRole("heading", { name: "Mis préstamos" })).toBeVisible();
  await expect(rows(page)).toHaveText([
    "Synthetic Late LoanEn atrasoActivoPréstamo 000000063Monto del préstamo20,000.00 MXNSaldo pendiente15,000.50 MXNPróximo pago2 ene 2027 · 1,010.00 MXN",
    "Synthetic Current LoanActivoPréstamo 000000065Monto del préstamo12,000.00 MXNSaldo pendiente9,000.00 MXNPróximo pago2 ene 2027 · 1,010.00 MXN",
    "Synthetic ApplicationPendiente de aprobaciónPréstamo 000000062Monto solicitado5,000.00 MXN",
    "Synthetic Closed LoanLiquidadoPréstamo 000000061Monto del préstamo12,000.00 MXNSaldo pendiente0.00 MXN",
    "Synthetic Rejected LoanRechazadoPréstamo 000000064Monto solicitado12,000.00 MXN",
  ]);
  // In development, StrictMode reads twice and cancels the first read.
  expect(state.loanLists.length).toBeGreaterThanOrEqual(1);
  // Only the active loans are read for their next payment, and only for what is needed.
  expect(
    [...new Set(state.loanReads.map((read) => read.url.pathname.split("/self/")[1]))].sort(),
  ).toEqual(["loans/63", "loans/65"]);
  for (const read of [...state.loanLists, ...state.loanReads]) {
    expect(read.headers.authorization).toBe(`Basic ${login.base64EncodedAuthenticationKey}`);
    expect(read.headers["fineract-platform-tenantid"]).toBe("mx470-synthetic");
  }
  for (const read of state.loanReads)
    expect(read.url.searchParams.get("fields")).toBe("id,delinquent");
  await expect(section(page).getByRole("alert")).toHaveCount(0);
});

test("a next payment that cannot be read stays on its loan", async ({ page }) => {
  await configure(page, { failingLoan: 63 });
  await signIn(page);
  await expect(page.getByTestId("loan-account-63")).toContainText("Próximo pagoNo disponible");
  await expect(page.getByTestId("loan-account-65")).toContainText(
    "Próximo pago2 ene 2027 · 1,010.00 MXN",
  );
  await expect(page.getByTestId("loan-account-63")).toContainText("Saldo pendiente15,000.50 MXN");
  await expect(section(page).getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("SECRET");
});

test("a list that cannot be read is explained, can be read again, and leaves the savings", async ({
  page,
}) => {
  const state = await configure(page, { listStatus: 500 });
  await signIn(page);
  await expect(section(page).getByRole("alert")).toHaveText(
    "No pudimos consultar tus préstamos. Intenta la consulta de nuevo.",
  );
  await expect(page.getByTestId("savings-account-42")).toBeVisible();
  state.listStatus = undefined;
  await section(page).getByRole("button", { name: "Reintentar" }).click();
  await expect(rows(page)).toHaveCount(5);
  await expect(section(page).getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("SECRET");
});

test("is fully translated into English and fits a phone", async ({ page }) => {
  await configure(page);
  // Signed in at the desktop width, where the header shows the language switch.
  await signIn(page, true);
  await expect(section(page).getByRole("heading", { name: "My loans" })).toBeVisible();
  await expect(page.getByTestId("loan-account-63")).toContainText(
    "Synthetic Late LoanIn arrearsActiveLoan 000000063Loan amount20,000.00 MXNOutstanding balance15,000.50 MXNNext paymentJan 2, 2027 · 1,010.00 MXN",
  );
  await expect(page.getByTestId("loan-account-61")).toContainText("Paid off");
  await expect(page.getByTestId("loan-account-62")).toContainText(
    "Requested principal5,000.00 MXN",
  );
  for (const [name, viewport] of [
    ["desktop", { width: 1440, height: 1000 }],
    // Tall enough for the whole list in one screenshot.
    ["mobile", { width: 390, height: 1400 }],
  ] as const) {
    await page.setViewportSize(viewport);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      name,
    ).toBeLessThanOrEqual(1);
    expect(
      (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
        .violations,
      name,
    ).toEqual([]);
    await section(page).screenshot({ path: `artifacts/mx470-loans-${name}.png` });
  }
});

test("opens a loan with its schedule and transactions, and comes back to its row", async ({
  page,
}) => {
  const state = await configure(page);
  // The day the fixture is read on: one payment paid, one overdue, one still to come.
  await page.clock.setFixedTime(new Date(`${loanToday}T12:00:00`));
  await signIn(page);
  const open = page.getByRole("button", {
    name: "Ver detalles de Synthetic Late Loan, préstamo 000000063",
  });
  await open.click();
  const details = page.getByTestId("loan-details");
  await expect(
    details.getByRole("heading", { level: 2, name: "Synthetic Late Loan" }),
  ).toBeFocused();
  await expect(section(page)).toHaveCount(0);
  await expect(details.locator("tbody tr")).toHaveText([
    "12 oct 20264,000.00120.000.004,120.008,000.00Pagado",
    "22 nov 20264,000.0080.0025.004,105.004,000.00Vencido",
    "315 dic 20264,000.0040.000.004,040.000.00Pendiente",
  ]);
  await expect(details.getByTestId("loan-transaction-102")).toContainText("Pago4,120.00 MXN");
  expect(state.detailReads.length).toBeGreaterThanOrEqual(1);
  for (const read of state.detailReads) {
    expect(read.url.searchParams.get("associations")).toBe("repaymentSchedule,transactions");
    expect(read.headers.authorization).toBe(`Basic ${login.base64EncodedAuthenticationKey}`);
  }
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.setViewportSize({ width: 390, height: 2400 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);
  await details.screenshot({ path: "artifacts/mx471-loan-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 2400 });
  await details.screenshot({ path: "artifacts/mx471-loan-desktop.png" });
  await details.getByRole("button", { name: "Volver a mi sesión" }).click();
  await expect(page.getByTestId("loan-details")).toHaveCount(0);
  await expect(open).toBeFocused();
});
