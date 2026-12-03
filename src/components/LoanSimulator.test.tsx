import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, LocaleToggle } from "../i18n";
import {
  parseSimulation,
  parseSimulationProducts,
  SimulationError,
  type LoanSimulationClient,
  type Simulation,
  type SimulationProduct,
} from "../lib/loans/simulation";
import { LoanSimulator } from "./LoanSimulator";
import {
  decreasingPayments,
  lastPaymentDiffers,
  monthlyRows,
  simulationProducts,
  simulationSchedule,
  type ScheduleRow,
} from "../../tests/fixtures/loanSimulation";

// US-E05-03 (MX-472): the public loan simulator, against a faked client.
beforeEach(() => localStorage.clear());
afterEach(cleanup);

/** In the order of the picker: fixed (22), fortnightly (23), interest-free (24), monthly (21). */
const loans = () => parseSimulationProducts(simulationProducts());
const schedule = (product: SimulationProduct, rows?: ScheduleRow[], downPayment = 0) =>
  parseSimulation(simulationSchedule(rows, undefined, { downPayment }), product);
type Products = LoanSimulationClient["products"];
type Calculate = LoanSimulationClient["calculate"];
function setup(
  products: Products = async () => loans(),
  calculate: Calculate = async (product) => schedule(product),
) {
  const client = { products: vi.fn(products), calculate: vi.fn(calculate) };
  const onSignIn = vi.fn();
  const view = render(
    <I18nProvider>
      <LocaleToggle />
      <LoanSimulator client={client} onSignIn={onSignIn} />
    </I18nProvider>,
  );
  return { client, onSignIn, ...view };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const fail = (code: SimulationError["code"], field?: SimulationError["field"]) => async () => {
  throw new SimulationError(code, field);
};

const simulator = () => screen.getByTestId("loan-simulator");
const status = () => simulator().querySelector('[role="status"]')!.textContent;
const alertText = () => simulator().querySelector('[role="alert"]')?.textContent;
const picker = () => screen.getByLabelText("Producto de préstamo") as HTMLSelectElement;
const amount = () => screen.queryByLabelText(/^Monto \(/) as HTMLInputElement | null;
const payments = () => screen.queryByLabelText("Número de pagos") as HTMLInputElement | null;
const options = () => [...picker().options].map((option) => option.text);
const choose = (id: number | "") => fireEvent.change(picker(), { target: { value: String(id) } });
const type = (field: HTMLInputElement | null, value: string) =>
  fireEvent.change(field!, { target: { value } });
const simulate = () => fireEvent.click(screen.getByText("Simular"));
const result = () => simulator().querySelector(".loan-simulation-result");
/** What a description list says for a term. */
function said(list: Element | null, label: string) {
  const term = [...(list?.querySelectorAll("dt") ?? [])].find((dt) => dt.textContent === label);
  return term?.nextElementSibling?.textContent;
}
const described = (field: HTMLElement) =>
  (field.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent);
async function simulated(id = 21) {
  await waitFor(() => expect(options()).toHaveLength(5));
  choose(id);
  simulate();
  await waitFor(() => expect(result()).not.toBeNull());
}

describe("the list of loans", () => {
  it("is read as the simulator opens, and says so while it waits", async () => {
    const list = deferred<SimulationProduct[]>();
    const { client } = setup(() => list.promise);
    expect(client.products).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(status()).toBe("Consultando los créditos…");
    expect(simulator().getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByLabelText("Producto de préstamo")).toBeNull();
    await act(async () => list.resolve(loans()));
    expect(status()).toBe("");
    expect(simulator().getAttribute("aria-busy")).toBe("false");
    expect(options()).toEqual([
      "Elige un crédito",
      "Synthetic fixed loan",
      "Synthetic fortnightly loan",
      "Synthetic interest-free loan",
      "Synthetic monthly loan",
    ]);
    // Nothing to fill in until a loan is chosen.
    expect(amount()).toBeNull();
    expect(payments()).toBeNull();
  });
  it("explains a list that could not be read, and reads it again", async () => {
    const { client } = setup(fail("unavailable"));
    await waitFor(() =>
      expect(alertText()).toBe("No pudimos consultar los créditos. Intenta de nuevo."),
    );
    client.products.mockImplementation(async () => loans());
    fireEvent.click(screen.getByText("Reintentar"));
    expect(status()).toBe("Consultando los créditos…");
    // The failure of the last read is not shown while the next one is on its way.
    expect(alertText()).toBeUndefined();
    await waitFor(() => expect(options()).toHaveLength(5));
    expect(client.products).toHaveBeenCalledTimes(2);
  });
  it("names each failure in plain words, and offers no retry on a site without a bank", async () => {
    for (const [code, text] of [
      ["offline", "Sin conexión a internet. Revisa tu conexión e inténtalo de nuevo."],
      ["malformed", "No pudimos verificar la respuesta de tu institución."],
      ["notConfigured", "El simulador no está disponible en este sitio."],
    ] as const) {
      setup(fail(code));
      await waitFor(() => expect(alertText(), code).toBe(text));
      expect(screen.queryByText("Reintentar") === null, code).toBe(code === "notConfigured");
      cleanup();
    }
    setup(async () => {
      throw new Error("SECRET_INTERNAL_STACK");
    });
    await waitFor(() =>
      expect(alertText()).toBe("No pudimos consultar los créditos. Intenta de nuevo."),
    );
    expect(document.body.textContent).not.toContain("SECRET");
  });
  it("says when there is nothing to simulate", async () => {
    setup(async () => []);
    await screen.findByText("Por ahora no hay créditos para simular.");
    expect(screen.queryByLabelText("Producto de préstamo")).toBeNull();
    expect(screen.queryByText("Simular")).toBeNull();
  });
  it("keeps only the answer of the read it still wants", async () => {
    const reads = [deferred<SimulationProduct[]>(), deferred<SimulationProduct[]>()];
    const [first, second] = reads;
    const client = {
      products: vi.fn<Products>(() => reads.shift()!.promise),
      calculate: vi.fn<Calculate>(),
    };
    // Like the app (main.tsx), in development: the effect runs twice and the first read is cancelled.
    render(
      <StrictMode>
        <I18nProvider>
          <LoanSimulator client={client} onSignIn={vi.fn()} />
        </I18nProvider>
      </StrictMode>,
    );
    expect(client.products).toHaveBeenCalledTimes(2);
    expect(client.products.mock.calls[0][0]!.aborted).toBe(true);
    await act(async () => second.resolve(loans()));
    // The cancelled read answers last, with another list.
    await act(async () => first.resolve(loans().slice(0, 1)));
    expect(options()).toHaveLength(5);
  });
  it("chooses the only loan there is", async () => {
    setup(async () => loans().filter((loan) => loan.id === 21));
    await waitFor(() => expect(picker().value).toBe("21"));
    expect(options()).toEqual(["Synthetic monthly loan"]);
    expect(amount()!.value).toBe("20000");
    expect(payments()!.value).toBe("12");
  });
});

describe("the form", () => {
  it("starts each loan with its own values, and shows its terms and limits", async () => {
    setup();
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    const terms = () => simulator().querySelector(".loan-simulator-terms");
    expect(amount()!.value).toBe("20000");
    expect(payments()!.value).toBe("12");
    expect(screen.getByText("Monto (MXN)", { exact: false })).toBeTruthy();
    expect(said(terms(), "Tasa")).toBe("18% anual");
    expect(said(terms(), "Tipo de interés")).toBe("Sobre saldos insolutos");
    expect(said(terms(), "Frecuencia de pago")).toBe("Mensual");
    expect(described(amount()!)).toEqual(["Mínimo 5,000.00 MXN, máximo 100,000.00 MXN"]);
    expect(described(payments()!)).toEqual(["Mínimo 6, máximo 24"]);

    choose(23);
    expect(amount()!.value).toBe("15000");
    expect(screen.getByText("Monto (KES)", { exact: false })).toBeTruthy();
    expect(said(terms(), "Tasa")).toBe("3% semanal (equivale a 156% anual)");
    expect(said(terms(), "Tipo de interés")).toBe("Sobre el monto original (tasa plana)");
    expect(said(terms(), "Frecuencia de pago")).toBe("Cada 2 semanas");
    expect(described(payments()!)).toEqual(["Mínimo 1, máximo 36"]);

    choose(24);
    expect(said(terms(), "Tasa")).toBe("Sin interés");
    expect(said(terms(), "Tipo de interés")).toBeUndefined();
    // No limits: no hint.
    expect(amount()!.hasAttribute("aria-describedby")).toBe(false);
    expect(payments()!.hasAttribute("aria-describedby")).toBe(false);
  });
  it("shows an amount and a number of payments the loan fixes as text, not as fields", async () => {
    const { client } = setup();
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(22);
    const terms = simulator().querySelector(".loan-simulator-terms");
    expect(amount()).toBeNull();
    expect(payments()).toBeNull();
    expect(said(terms, "Monto")).toBe("Fijo: 50,000 MXN");
    expect(said(terms, "Número de pagos")).toBe("Fijo: 17");
    simulate();
    await waitFor(() => expect(result()).not.toBeNull());
    expect(client.calculate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 22 }),
      expect.objectContaining({ principal: 50000, repayments: 17 }),
      expect.any(AbortSignal),
    );
  });
  it("shows one problem at a time on its field, moves the focus there, and sends nothing", async () => {
    const { client } = setup();
    await waitFor(() => expect(options()).toHaveLength(5));
    simulate();
    expect(alertText()).toBe("Elige un crédito.");
    expect(picker().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(picker());

    choose(21);
    // Changing the form puts the problem away.
    expect(alertText()).toBeUndefined();
    expect(picker().hasAttribute("aria-invalid")).toBe(false);
    // The same two fields all along: looked up once, as label queries are slow.
    const inputs = { amount: amount()!, payments: payments()! };
    const button = screen.getByText("Simular");
    const cases: [keyof typeof inputs, string, string][] = [
      ["amount", "", "Escribe el monto."],
      [
        "amount",
        "20 000",
        "Escribe el importe solo con números y punto decimal, por ejemplo 1250.50.",
      ],
      ["amount", "0", "El importe debe ser mayor que cero."],
      ["amount", "20000.505", "Esta moneda admite como máximo 2 decimales."],
      ["amount", "4999", "El monto mínimo es 5,000.00 MXN."],
      ["amount", "100001", "El monto máximo es 100,000.00 MXN."],
      ["payments", "", "Escribe el número de pagos."],
      ["payments", "1.5", "Escribe solo números, sin decimales."],
      ["payments", "0", "El número de pagos debe ser mayor que cero."],
      ["payments", "5", "Mínimo 6 pagos."],
      ["payments", "25", "Máximo 24 pagos."],
    ];
    for (const [name, value, text] of cases) {
      const field = inputs[name];
      const other = inputs[name === "amount" ? "payments" : "amount"];
      type(inputs.amount, "20000");
      type(inputs.payments, "12");
      type(field, value);
      fireEvent.click(button);
      expect(alertText(), value).toBe(text);
      expect(field.getAttribute("aria-invalid"), value).toBe("true");
      expect(other.hasAttribute("aria-invalid"), value).toBe(false);
      expect(described(field).slice(-1)[0], value).toBe(text);
      expect(document.activeElement, value).toBe(field);
    }
    expect(client.calculate).not.toHaveBeenCalled();
  });
  it("names a currency without decimals", async () => {
    setup(async () => [
      ...loans().filter((loan) => loan.id === 24),
      {
        ...loans().find((loan) => loan.id === 21)!,
        id: 30,
        currency: { code: "MXN", decimalPlaces: 0 },
      },
    ]);
    await waitFor(() => expect(options()).toHaveLength(3));
    choose(30);
    type(amount(), "20000.5");
    simulate();
    expect(alertText()).toBe("Esta moneda no admite decimales.");
  });
});

describe("the simulation", () => {
  it("sends the chosen loan and values, says it is calculating, and gives the focus to the result", async () => {
    const answer = deferred<Simulation>();
    const { client } = setup(undefined, () => answer.promise);
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    type(amount(), "5,000.50");
    type(payments(), "12");
    simulate();
    expect(client.calculate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 21 }),
      expect.objectContaining({ principal: 5000.5, repayments: 12 }),
      expect.any(AbortSignal),
    );
    expect(status()).toBe("Calculando…");
    expect(simulator().getAttribute("aria-busy")).toBe("true");
    // The schedule of what was asked for: 5,000.50 in 12 payments, with 1 % a month on the balance.
    await act(async () => answer.resolve(schedule(loans()[3], monthlyRows(5000.5, 12))));
    expect(status()).toBe("");
    const heading = screen.getByText("Tu simulación");
    expect(document.activeElement).toBe(heading);
    expect(said(result(), "Monto del crédito")).toBe("5,000.50 MXN");
    expect(said(result(), "Cada pago")).toBe("Primer pago 466.01 MXN, último pago 428.75 MXN");
    expect(said(result(), "Número de pagos")).toBe("12");
    expect(said(result(), "Tasa")).toBe("18% anual");
    expect(said(result(), "Frecuencia de pago")).toBe("Mensual");
    expect(said(result(), "Interés total")).toBe("325.56 MXN");
    expect(said(result(), "Total a pagar")).toBe("5,326.06 MXN");
    expect(said(result(), "Cargos")).toBeUndefined();
    expect(said(result(), "Enganche")).toBeUndefined();
    expect(result()!.querySelectorAll("tbody tr")).toHaveLength(12);
    const dates = [...result()!.querySelectorAll("dl time")].map((time) =>
      time.getAttribute("dateTime"),
    );
    expect(dates).toEqual(["2027-01-02", "2027-12-02"]);
    expect(result()!.querySelector(".loan-simulator-note")!.textContent).toContain(
      "como si el crédito se entregara hoy (",
    );
  });
  it("lays the schedule out as a table that can be scrolled with the keyboard", async () => {
    setup();
    await simulated();
    const region = result()!.querySelector('[role="region"]')!;
    expect(region.getAttribute("tabindex")).toBe("0");
    const caption = document.getElementById(region.getAttribute("aria-labelledby")!)!;
    expect(caption.tagName).toBe("CAPTION");
    expect(caption.textContent).toBe("Calendario de pagos (MXN)");
    const table = region.querySelector("table")!;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "No.",
      "Fecha",
      "Capital",
      "Interés",
      "Pago",
      "Saldo",
    ]);
    expect(
      [...table.querySelectorAll("thead th")].every((th) => th.getAttribute("scope") === "col"),
    ).toBe(true);
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector("th")!.getAttribute("scope")).toBe("row");
    expect(rows[0].querySelector("time")!.getAttribute("dateTime")).toBe("2027-01-02");
    expect([...rows[0].children].map((cell) => cell.textContent).slice(2)).toEqual([
      "990.00",
      "20.00",
      "1,010.00",
      "2,010.00",
    ]);
  });
  it("says how much each payment is when they are not all the same", async () => {
    for (const [rows, text] of [
      [lastPaymentDiffers, "1,010.00 MXN; el último, 1,015.00 MXN"],
      [decreasingPayments, "Primer pago 1,030.00 MXN, último pago 1,010.00 MXN"],
    ] as const) {
      setup(undefined, async (product) => schedule(product, rows));
      await simulated();
      expect(said(result(), "Cada pago")).toBe(text);
      cleanup();
    }
  });
  it("shows a down payment apart, and counts and dates only the regular payments", async () => {
    // Like bank-1's CREDITO AUTOMOTRIZ: the product data does not say it, the schedule does.
    setup(undefined, async (product) => schedule(product, lastPaymentDiffers, 9000));
    await simulated();
    expect(said(result(), "Monto del crédito")).toBe("12,000.00 MXN");
    expect(said(result(), "Enganche")).toMatch(/^9,000\.00 MXN \(.+\)$/);
    expect(said(result(), "Cada pago")).toBe("1,010.00 MXN; el último, 1,015.00 MXN");
    expect(said(result(), "Número de pagos")).toBe("3");
    const dates = [...result()!.querySelectorAll("dl time")].map((time) =>
      time.getAttribute("dateTime"),
    );
    // The down payment, the first payment and the last one.
    expect(dates).toEqual(["2026-12-02", "2027-01-02", "2027-03-02"]);
    const rows = [...result()!.querySelectorAll("tbody tr")];
    expect(rows.map((row) => row.querySelector("th")!.textContent)).toEqual([
      "Enganche",
      "1",
      "2",
      "3",
    ]);
    expect(rows[0].querySelector("time")!.getAttribute("dateTime")).toBe("2026-12-02");
    expect(rows[0].children[4].textContent).toBe("9,000.00");
  });
  it("shows fees only when there are some", async () => {
    setup(undefined, async (product) =>
      schedule(product, [
        [1000, 10, 25],
        [1000, 0],
      ]),
    );
    await simulated();
    expect(said(result(), "Cargos")).toBe("25.00 MXN");
    const table = result()!.querySelector("table")!;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toContain("Cargos");
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows.map((row) => row.children[4].textContent)).toEqual(["25.00", "0.00"]);
  });
  it("puts away the result when anything changes, and never shows a late answer", async () => {
    const answers: ReturnType<typeof deferred<Simulation>>[] = [];
    const { client } = setup(undefined, () => {
      answers.push(deferred<Simulation>());
      return answers[answers.length - 1].promise;
    });
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    simulate();
    await act(async () => answers[0].resolve(schedule(loans()[3])));
    expect(result()).not.toBeNull();
    type(amount(), "25000");
    expect(result()).toBeNull();

    // A change while calculating drops the calculation.
    simulate();
    type(payments(), "13");
    expect(client.calculate.mock.calls[1][2]!.aborted).toBe(true);
    expect(status()).toBe("");
    await act(async () => answers[1].resolve(schedule(loans()[3])));
    expect(result()).toBeNull();

    // Simulating again replaces the calculation on its way.
    simulate();
    simulate();
    expect(client.calculate.mock.calls[2][2]!.aborted).toBe(true);
    await act(async () => answers[2].resolve(schedule(loans()[3], decreasingPayments)));
    expect(result()).toBeNull();
    await act(async () => answers[3].resolve(schedule(loans()[3])));
    expect(said(result(), "Cada pago")).toBe("1,010.00 MXN");
  });
  it("puts a value the bank refused on its field", async () => {
    setup(undefined, fail("invalid", "repayments"));
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    simulate();
    const text = "El banco no aceptó estos datos. Revisa el monto y el número de pagos.";
    await waitFor(() => expect(alertText()).toBe(text));
    expect(payments()!.getAttribute("aria-invalid")).toBe("true");
    expect(amount()!.hasAttribute("aria-invalid")).toBe(false);
    // The focus moves in an effect, just after the answer is shown.
    await waitFor(() => expect(document.activeElement).toBe(payments()));
  });
  it("says a refusal without a field, or on a value the loan fixes, in general words", async () => {
    for (const [id, field] of [
      [21, undefined],
      [22, "principal"],
    ] as const) {
      setup(undefined, fail("invalid", field));
      await waitFor(() => expect(options()).toHaveLength(5));
      choose(id);
      simulate();
      await waitFor(() =>
        expect(alertText()).toBe(
          "El banco no aceptó estos datos. Revisa el monto y el número de pagos.",
        ),
      );
      expect(simulator().querySelector('[aria-invalid="true"]')).toBeNull();
      cleanup();
    }
  });
  it("reads the list again when the loan is no longer offered", async () => {
    const { client } = setup(undefined, fail("missing"));
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    simulate();
    const text = "Este crédito ya no está disponible.";
    await waitFor(() => expect(alertText()).toBe(text));
    expect(client.products).toHaveBeenCalledTimes(2);
    expect(picker().value).toBe("");
    expect(document.activeElement).toBe(picker());
    expect(amount()).toBeNull();
    await waitFor(() => expect(status()).toBe(""));
    expect(alertText()).toBe(text);
  });
  it("sends nothing while the list is read again, and shows no loan the new list no longer has", async () => {
    const again = deferred<SimulationProduct[]>();
    const { client } = setup(undefined, fail("missing"));
    await waitFor(() => expect(options()).toHaveLength(5));
    client.products.mockImplementationOnce(() => again.promise);
    choose(21);
    simulate();
    await waitFor(() => expect(alertText()).toBe("Este crédito ya no está disponible."));
    expect(status()).toBe("Consultando los créditos…");
    const button = screen.getByText("Simular") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // Another loan, chosen meanwhile, with an amount under its minimum, sent with Enter.
    choose(23);
    type(amount(), "100");
    fireEvent.submit(picker().closest("form")!);
    expect(client.calculate).toHaveBeenCalledOnce();
    expect(alertText()).toBeUndefined();
    // The new list no longer has it: no loan is chosen, and the picker says so.
    await act(async () => again.resolve(loans().filter((loan) => loan.id !== 23)));
    expect(button.disabled).toBe(false);
    expect(picker().selectedOptions[0]?.text).toBe("Elige un crédito");
    expect(amount()).toBeNull();
  });
  it("explains a calculation that failed in plain words", async () => {
    for (const [answer, text] of [
      [fail("unavailable"), "No pudimos calcular la simulación. Intenta de nuevo."],
      [fail("offline"), "Sin conexión a internet. Revisa tu conexión e inténtalo de nuevo."],
      [fail("malformed"), "No pudimos verificar la respuesta de tu institución."],
      [
        async () => {
          throw new Error("SECRET_INTERNAL_STACK");
        },
        "No pudimos calcular la simulación. Intenta de nuevo.",
      ],
    ] as const) {
      setup(undefined, answer);
      await waitFor(() => expect(options()).toHaveLength(5));
      choose(21);
      simulate();
      await waitFor(() => expect(alertText()).toBe(text));
      expect(document.body.textContent).not.toContain("SECRET");
      expect(result()).toBeNull();
      cleanup();
    }
  });
  it("sends the visitor to sign in to apply", async () => {
    const { onSignIn } = setup();
    await simulated();
    fireEvent.click(screen.getByText("Inicia sesión para solicitarlo"));
    expect(onSignIn).toHaveBeenCalledOnce();
  });
  it("speaks English when switched, keeping the form and the result without asking again", async () => {
    const { client } = setup();
    await simulated();
    fireEvent.click(screen.getByText("EN"));
    expect(screen.getByText("Your simulation")).toBeTruthy();
    expect(said(result(), "Each payment")).toBe("1,010.00 MXN");
    expect(said(result(), "Rate")).toBe("18% per year");
    expect(said(result(), "Repayment frequency")).toBe("Monthly");
    expect(said(result(), "Interest type")).toBe("On the declining balance");
    expect(result()!.querySelector("caption")!.textContent).toBe("Repayment schedule (MXN)");
    expect(result()!.querySelector(".loan-simulator-note")!.textContent).toContain(
      "as if the loan were disbursed today (",
    );
    expect(screen.getByText("Sign in to apply")).toBeTruthy();
    expect(screen.getByLabelText("Loan product")).toBeTruthy();
    expect(described(screen.getByLabelText(/^Amount \(/))).toEqual([
      "Minimum 5,000.00 MXN, maximum 100,000.00 MXN",
    ]);
    expect(client.calculate).toHaveBeenCalledOnce();
    expect(client.products).toHaveBeenCalledOnce();
  });
  it("drops a calculation still on its way when it closes", async () => {
    const { client, unmount } = setup(undefined, () => new Promise<Simulation>(() => {}));
    await waitFor(() => expect(options()).toHaveLength(5));
    choose(21);
    simulate();
    unmount();
    expect(client.calculate.mock.calls[0][2]!.aborted).toBe(true);
  });
});
