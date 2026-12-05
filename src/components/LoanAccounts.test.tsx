import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, LocaleToggle } from "../i18n";
import { AccountsError } from "../lib/accounts/client";
import {
  parseLoanAccounts,
  parseNextPayment,
  type ClientLoans,
  type LoanAccountsClient,
  type NextPayment,
} from "../lib/accounts/loans";
import { LoanAccounts } from "./LoanAccounts";
import { loanAccounts, loanDelinquency } from "../../tests/fixtures/loanAccounts";

// US-E05-01 (MX-470): the loans of the signed-in customer, against a faked client.
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const groups = (offsets = [0]): ClientLoans[] =>
  offsets.map((offset, index) => ({
    clientId: 9001 + index,
    loans: parseLoanAccounts(loanAccounts(offset), 9001 + index),
  }));
const next = (id: number) => parseNextPayment(loanDelinquency(id), id);
function setup(
  listLoans: LoanAccountsClient["listLoans"] = async () => groups(),
  nextPayment: LoanAccountsClient["nextPayment"] = async (id) => next(id),
) {
  const client = { listLoans: vi.fn(listLoans), nextPayment: vi.fn(nextPayment) };
  const expired = vi.fn();
  const view = render(
    <I18nProvider>
      <LocaleToggle />
      <LoanAccounts client={client} onExpired={expired} />
    </I18nProvider>,
  );
  return { client, expired, ...view };
}
const fail = (code: AccountsError["code"]) => async (): Promise<never> => {
  throw new AccountsError(code);
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}
const section = () => screen.getByTestId("loan-accounts");
const rows = () => section().querySelectorAll("li.account-item");
const row = (id: number) => screen.getByTestId(`loan-account-${id}`);
const alertText = () => section().querySelector('[role="alert"]')?.textContent;
/** What a loan's description list says for a term. */
function said(id: number, label: string) {
  const term = [...row(id).querySelectorAll("dt")].find((dt) => dt.textContent === label);
  return term?.nextElementSibling?.textContent;
}

describe("the list", () => {
  it("is read as the home opens, says so, and lists active loans first", async () => {
    const list = deferred<ClientLoans[]>();
    const { client } = setup(() => list.promise);
    expect(client.listLoans).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(section().getAttribute("aria-busy")).toBe("true");
    expect(section().querySelector('[role="status"]')!.textContent).toBe(
      "Consultando tus préstamos…",
    );
    await act(async () => list.resolve(groups()));
    expect(section().getAttribute("aria-busy")).toBe("false");
    expect([...rows()].map((item) => item.getAttribute("data-testid"))).toEqual([
      "loan-account-63",
      "loan-account-65",
      "loan-account-62",
      "loan-account-61",
      "loan-account-64",
    ]);
    expect(screen.getByRole("heading", { level: 2, name: "Mis préstamos" })).toBeTruthy();
  });
  it("shows the product, the status, the number and the amounts of each loan", async () => {
    setup();
    await waitFor(() => expect(rows()).toHaveLength(5));
    const late = within(row(63));
    expect(late.getByText("Synthetic Late Loan")).toBeTruthy();
    expect(late.getByText("Activo")).toBeTruthy();
    expect(late.getByText("En atraso")).toBeTruthy();
    expect(late.getByText("Préstamo 000000063")).toBeTruthy();
    expect(said(63, "Monto del préstamo")).toBe("20,000.00 MXN");
    expect(said(63, "Saldo pendiente")).toBe("15,000.50 MXN");
    // An application: what was asked for, no balance and no next payment.
    expect(within(row(62)).getByText("Pendiente de aprobación")).toBeTruthy();
    expect(said(62, "Monto solicitado")).toBe("5,000.00 MXN");
    expect(said(62, "Saldo pendiente")).toBeUndefined();
    expect(said(62, "Próximo pago")).toBeUndefined();
    // A paid-off loan: its balance, and no next payment.
    expect(within(row(61)).getByText("Liquidado")).toBeTruthy();
    expect(said(61, "Saldo pendiente")).toBe("0.00 MXN");
    expect(said(61, "Próximo pago")).toBeUndefined();
    expect(within(row(64)).getByText("Rechazado")).toBeTruthy();
    expect(within(row(65)).queryByText("En atraso")).toBeNull();
  });
  it("explains a list that could not be read, and reads it again", async () => {
    const { client } = setup(fail("unavailable"));
    await waitFor(() =>
      expect(alertText()).toBe("No pudimos consultar tus préstamos. Intenta la consulta de nuevo."),
    );
    client.listLoans.mockImplementation(async () => groups());
    fireEvent.click(screen.getByText("Reintentar"));
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(alertText()).toBeUndefined();
    expect(client.listLoans).toHaveBeenCalledTimes(2);
  });
  it("names each failure in plain words, offers no retry when it is refused, and ends an expired session", async () => {
    for (const [code, text] of [
      ["offline", "Sin conexión a internet. Revisa tu conexión e inténtalo de nuevo."],
      ["malformed", "No pudimos verificar la respuesta de tu institución."],
      ["denied", "Tu institución no autorizó esta consulta. No se muestran datos protegidos."],
    ] as const) {
      setup(fail(code));
      await waitFor(() => expect(alertText(), code).toBe(text));
      expect(screen.queryByText("Reintentar") === null, code).toBe(code === "denied");
      cleanup();
    }
    const { expired } = setup(fail("expired"));
    await waitFor(() => expect(expired).toHaveBeenCalledOnce());
    expect(alertText()).toBeUndefined();
  });
  it("says when there are no loans, and groups the loans of each client", async () => {
    setup(async () => [{ clientId: 9001, loans: [] }]);
    await screen.findByText("Aún no tienes préstamos.");
    cleanup();
    setup(async () => [...groups([0]), { clientId: 9002, loans: [] }]);
    await screen.findByText("Cliente 9001");
    expect(screen.getByText("Cliente 9002")).toBeTruthy();
    expect(screen.getByText("Sin préstamos.")).toBeTruthy();
  });
});

describe("the next payment", () => {
  it("is read for each active loan only, and shows its date and amount", async () => {
    const { client } = setup();
    await waitFor(() => expect(said(63, "Próximo pago")).toBe("2 ene 2027 · 1,010.00 MXN"));
    expect(client.nextPayment.mock.calls.map(([id]) => id).sort()).toEqual([63, 65]);
    expect(row(63).querySelector("dd time")!.getAttribute("dateTime")).toBe("2027-01-02");
  });
  it("says it is being read, that none is due, or that it is not available, loan by loan", async () => {
    const reads = new Map<number, ReturnType<typeof deferred<NextPayment | undefined>>>([
      [63, deferred()],
      [65, deferred()],
    ]);
    setup(undefined, (id) => reads.get(id)!.promise);
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(said(63, "Próximo pago")).toBe("Consultando…");
    expect(said(65, "Próximo pago")).toBe("Consultando…");
    await act(async () => reads.get(65)!.resolve(undefined));
    expect(said(65, "Próximo pago")).toBe("Sin pagos pendientes");
    expect(said(63, "Próximo pago")).toBe("Consultando…");
    // A failure stays on its own loan: the list and the other loans are unchanged.
    await act(async () => reads.get(63)!.reject(new AccountsError("unavailable")));
    expect(said(63, "Próximo pago")).toBe("No disponible");
    expect(said(65, "Próximo pago")).toBe("Sin pagos pendientes");
    expect(said(63, "Saldo pendiente")).toBe("15,000.50 MXN");
    expect(alertText()).toBeUndefined();
  });
  it("ends an expired session", async () => {
    const { expired } = setup(undefined, fail("expired"));
    await waitFor(() => expect(expired).toHaveBeenCalled());
  });
  it("stops reading when the home closes", async () => {
    const { client, unmount } = setup(undefined, () => new Promise(() => {}));
    await waitFor(() => expect(client.nextPayment).toHaveBeenCalledTimes(2));
    unmount();
    expect(client.nextPayment.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
    expect(client.listLoans.mock.calls[0][0]!.aborted).toBe(true);
  });
});

it("speaks English when switched", async () => {
  setup();
  await waitFor(() => expect(said(63, "Próximo pago")).toBe("2 ene 2027 · 1,010.00 MXN"));
  fireEvent.click(screen.getByText("EN"));
  expect(screen.getByRole("heading", { level: 2, name: "My loans" })).toBeTruthy();
  expect(within(row(63)).getByText("In arrears")).toBeTruthy();
  expect(within(row(63)).getByText("Loan 000000063")).toBeTruthy();
  expect(said(63, "Loan amount")).toBe("20,000.00 MXN");
  expect(said(63, "Outstanding balance")).toBe("15,000.50 MXN");
  expect(said(63, "Next payment")).toBe("Jan 2, 2027 · 1,010.00 MXN");
  expect(said(62, "Requested principal")).toBe("5,000.00 MXN");
  expect(within(row(61)).getByText("Paid off")).toBeTruthy();
});

describe("opening a loan", () => {
  it("opens a loan from its row, and gives the focus back to that row", async () => {
    const opened = vi.fn();
    const focused = vi.fn();
    const client = {
      listLoans: vi.fn(async () => groups()),
      nextPayment: vi.fn(async (id: number) => next(id)),
    };
    const view = (focusLoan?: number) => (
      <I18nProvider>
        <LoanAccounts
          client={client}
          onExpired={vi.fn()}
          onOpen={opened}
          focusLoan={focusLoan}
          onFocused={focused}
        />
      </I18nProvider>
    );
    const { unmount } = render(view());
    const open = await screen.findByRole("button", {
      name: "Ver detalles de Synthetic Late Loan, préstamo 000000063",
    });
    fireEvent.click(open);
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: 63 }));
    expect(focused).not.toHaveBeenCalled();
    // Back from the loan: the list is read again and the row gets the focus.
    unmount();
    render(view(63));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", {
          name: "Ver detalles de Synthetic Late Loan, préstamo 000000063",
        }),
      ),
    );
    expect(focused).toHaveBeenCalledOnce();
  });
  it("gives the focus to the list when the loan is no longer in it", async () => {
    render(
      <I18nProvider>
        <LoanAccounts
          client={{
            listLoans: vi.fn(async () => groups()),
            nextPayment: vi.fn(async () => undefined),
          }}
          onExpired={vi.fn()}
          onOpen={vi.fn()}
          focusLoan={999}
          onFocused={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Mis préstamos" })),
    );
  });
});

it("keeps the loan to come back to while the list fails, and focuses it once it is read", async () => {
  const focused = vi.fn();
  const client = {
    listLoans: vi.fn<LoanAccountsClient["listLoans"]>(async () => {
      throw new AccountsError("unavailable");
    }),
    nextPayment: vi.fn(async (id: number) => next(id)),
  };
  render(
    <I18nProvider>
      <LoanAccounts
        client={client}
        onExpired={vi.fn()}
        onOpen={vi.fn()}
        focusLoan={63}
        onFocused={focused}
      />
    </I18nProvider>,
  );
  await screen.findByText("No pudimos consultar tus préstamos. Intenta la consulta de nuevo.");
  expect(focused).not.toHaveBeenCalled();
  client.listLoans.mockImplementation(async () => groups());
  fireEvent.click(screen.getByText("Reintentar"));
  const row = await screen.findByRole("button", {
    name: "Ver detalles de Synthetic Late Loan, préstamo 000000063",
  });
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(focused).toHaveBeenCalledOnce();
});
