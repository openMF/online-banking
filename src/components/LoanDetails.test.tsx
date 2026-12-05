import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, LocaleToggle } from "../i18n";
import { AccountsError } from "../lib/accounts/client";
import { parseLoanDetails, type LoanDetails as Details } from "../lib/accounts/loanDetails";
import { parseLoanAccounts } from "../lib/accounts/loans";
import type { LoanChargesClient } from "../lib/loans/charges";
import type { GuarantorClient } from "../lib/loans/guarantors";
import { LoanDetails } from "./LoanDetails";
import { loanAccounts } from "../../tests/fixtures/loanAccounts";
import { loanDetails, loanToday } from "../../tests/fixtures/loanDetails";

// US-E05-02 (MX-471): one loan of the signed-in customer, against faked clients.
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const row = parseLoanAccounts(loanAccounts(), 9001).find((loan) => loan.id === 63)!;
const details = (data: unknown = loanDetails(), id = 63) =>
  parseLoanDetails(data, [9001], id, loanToday);
function setup(answer: () => Promise<Details> = async () => details()) {
  const client = { details: vi.fn(answer) };
  const charges = { list: vi.fn(async () => []) } as unknown as LoanChargesClient;
  const guarantors = { list: vi.fn(async () => []) } as unknown as GuarantorClient;
  const expired = vi.fn();
  const close = vi.fn();
  const view = render(
    <I18nProvider>
      <LocaleToggle />
      <LoanDetails
        client={client}
        charges={charges}
        guarantors={guarantors}
        loan={row}
        onExpired={expired}
        onClose={close}
      />
    </I18nProvider>,
  );
  return { client, charges, guarantors, expired, close, ...view };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
const screenOf = () => screen.getByTestId("loan-details");
const alertText = () => screenOf().querySelector('[role="alert"]')?.textContent;
/** What the first description list with this term says. */
function said(label: string) {
  const term = [...screenOf().querySelectorAll("dt")].find((dt) => dt.textContent === label);
  return term?.nextElementSibling?.textContent;
}
const table = () => screenOf().querySelector("table")!;
const cells = (index: number) =>
  [...table().querySelectorAll("tbody tr")[index].children].map((cell) => cell.textContent);

describe("the loan screen", () => {
  it("names the loan from its row, takes the focus, and reads the loan", async () => {
    const answer = deferred<Details>();
    const { client } = setup(() => answer.promise);
    const heading = screen.getByRole("heading", { level: 2, name: "Synthetic Late Loan" });
    expect(document.activeElement).toBe(heading);
    expect(within(screenOf()).getByText("En atraso")).toBeTruthy();
    expect(within(screenOf()).getByText("Préstamo 000000063")).toBeTruthy();
    expect(screenOf().querySelector('[role="status"]')!.textContent).toBe(
      "Consultando tu préstamo…",
    );
    expect(client.details).toHaveBeenCalledWith(63, expect.any(AbortSignal));
    await act(async () => answer.resolve(details()));
    expect(screenOf().getAttribute("aria-busy")).toBe("false");
  });
  it("sums the loan up", async () => {
    setup();
    await waitFor(() => expect(said("Saldo pendiente")).toBe("8,145.00 MXN"));
    expect(said("Monto del préstamo")).toBe("12,000.00 MXN");
    expect(said("Monto desembolsado")).toBe("12,000.00 MXN");
    expect(said("Total pagado")).toBe("4,120.00 MXN");
    expect(said("Monto vencido")).toBe("4,105.00 MXN");
    expect(said("Interés pendiente")).toBe("120.00 MXN");
    expect(said("Cargos pendientes")).toBe("25.00 MXN");
    expect(said("Próximo pago")).toBe("2 nov 2026 · 4,105.00 MXN");
    expect(said("Tasa")).toBe("1% mensual (equivale a 12% anual)");
    expect(said("Número de pagos")).toBe("3");
    expect(said("Frecuencia de pago")).toBe("Mensual");
    expect(said("Fecha de desembolso")).toBe("2 sep 2026");
    expect(said("Fecha de vencimiento")).toBe("15 dic 2026");
    expect(said("Fecha de cierre")).toBeUndefined();
  });
  it("lays the schedule out as a table, with the state of each payment", async () => {
    setup();
    await waitFor(() => expect(screenOf().querySelector("table")).not.toBeNull());
    const region = screenOf().querySelector('[role="region"]')!;
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(document.getElementById(region.getAttribute("aria-labelledby")!)!.textContent).toBe(
      "Calendario de pagos (MXN)",
    );
    expect([...table().querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "No.",
      "Fecha",
      "Capital",
      "Interés",
      "Cargos",
      "Pago",
      "Saldo",
      "Estado",
    ]);
    expect(cells(0)).toEqual([
      "1",
      "2 oct 2026",
      "4,000.00",
      "120.00",
      "0.00",
      "4,120.00",
      "8,000.00",
      "Pagado",
    ]);
    expect(cells(1)).toEqual([
      "2",
      "2 nov 2026",
      "4,000.00",
      "80.00",
      "25.00",
      "4,105.00",
      "4,000.00",
      "Vencido",
    ]);
    expect(cells(2)).toEqual([
      "3",
      "15 dic 2026",
      "4,000.00",
      "40.00",
      "0.00",
      "4,040.00",
      "0.00",
      "Pendiente",
    ]);
    expect(table().querySelectorAll("tbody tr")[1].className).toBe("loan-period-overdue");
  });
  it("shows a down payment apart in the schedule", async () => {
    const data = loanDetails();
    const periods = data.repaymentSchedule.periods as Record<string, unknown>[];
    periods[1] = { ...periods[1], downPaymentPeriod: true };
    setup(async () => details(data));
    await waitFor(() => expect(screenOf().querySelector("table")).not.toBeNull());
    expect([...table().querySelectorAll("tbody th")].map((th) => th.textContent)).toEqual([
      "Enganche",
      "1",
      "2",
    ]);
  });
  it("lists the transactions newest first, with how each payment was split", async () => {
    setup();
    await screen.findByTestId("loan-transaction-102");
    const items = [...screenOf().querySelectorAll('li[data-testid^="loan-transaction-"]')];
    expect(items.map((item) => item.getAttribute("data-testid"))).toEqual([
      "loan-transaction-102",
      "loan-transaction-101",
    ]);
    expect(items[0].textContent).toBe(
      "Pago4,120.00 MXN2 oct 2026 · Saldo 8,000.00 MXNCapital 4,000.00 MXN · Interés 120.00 MXN · Cargos 0.00 MXN",
    );
    // A disbursement is all principal: no split.
    expect(items[1].textContent).toBe("Desembolso12,000.00 MXN2 sep 2026 · Saldo 12,000.00 MXN");
  });
  it("shows an application without a schedule or transactions", async () => {
    setup(async () =>
      details(
        loanDetails(63, {
          status: {
            id: 100,
            code: "loanStatusType.submitted.and.pending.approval",
            value: "Pending",
          },
          summary: null,
          repaymentSchedule: null,
          transactions: [],
          delinquent: null,
          inArrears: false,
        }),
      ),
    );
    await screen.findByText("Este préstamo aún no tiene calendario de pagos.");
    expect(said("Monto solicitado")).toBe("12,000.00 MXN");
    expect(said("Saldo pendiente")).toBeUndefined();
    expect(screen.getByText("No hay movimientos para mostrar.")).toBeTruthy();
    expect(within(screenOf()).getByText("Pendiente de aprobación")).toBeTruthy();
  });
  it("offers the loan's charges and guarantors, read for this loan when opened", async () => {
    const { charges, guarantors } = setup();
    fireEvent.click(await screen.findByText("Ver cargos del préstamo"));
    await waitFor(() => expect(vi.mocked(charges.list)).toHaveBeenCalled());
    expect(vi.mocked(charges.list).mock.calls[0][0]).toBe(63);
    fireEvent.click(screen.getByText("Ver garantes"));
    await waitFor(() => expect(vi.mocked(guarantors.list)).toHaveBeenCalled());
    expect(vi.mocked(guarantors.list).mock.calls[0][0]).toBe(63);
  });
  it("explains a loan that could not be read, and reads it again", async () => {
    const { client } = setup(async () => {
      throw new AccountsError("unavailable");
    });
    await waitFor(() =>
      expect(alertText()).toBe("No pudimos consultar este préstamo. Intenta la consulta de nuevo."),
    );
    client.details.mockImplementation(async () => details());
    fireEvent.click(screen.getByText("Reintentar"));
    await waitFor(() => expect(said("Saldo pendiente")).toBe("8,145.00 MXN"));
    expect(alertText()).toBeUndefined();
  });
  it("offers no retry when it is refused, and ends an expired session", async () => {
    setup(async () => {
      throw new AccountsError("denied");
    });
    await waitFor(() =>
      expect(alertText()).toBe(
        "Tu institución no autorizó esta consulta. No se muestran datos protegidos.",
      ),
    );
    expect(screen.queryByText("Reintentar")).toBeNull();
    cleanup();
    const { expired } = setup(async () => {
      throw new AccountsError("expired");
    });
    await waitFor(() => expect(expired).toHaveBeenCalledOnce());
  });
  it("goes back to the session", async () => {
    const { close } = setup();
    fireEvent.click(screen.getByText("Volver a mi sesión"));
    expect(close).toHaveBeenCalledOnce();
  });
  it("speaks English when switched", async () => {
    setup();
    await waitFor(() => expect(said("Saldo pendiente")).toBe("8,145.00 MXN"));
    fireEvent.click(screen.getByText("EN"));
    expect(said("Outstanding balance")).toBe("8,145.00 MXN");
    expect(said("Amount overdue")).toBe("4,105.00 MXN");
    expect(said("Next payment")).toBe("Nov 2, 2026 · 4,105.00 MXN");
    expect(table().querySelector("caption")!.textContent).toBe("Repayment schedule (MXN)");
    expect(cells(1).slice(-1)).toEqual(["Overdue"]);
    expect(screen.getByTestId("loan-transaction-101").textContent).toContain("Disbursement");
    expect(screen.getByText("Back to my session")).toBeTruthy();
  });
});
