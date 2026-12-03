import { afterEach, describe, expect, it, vi } from "vitest";
import { resetNetworkActivity } from "../network";
import { SelfServiceConfigError } from "../self-service-config";
import {
  checkSimulationInput,
  createLoanSimulationClient,
  parseSimulation,
  parseSimulationProducts,
  simulationRequest,
  SimulationError,
} from "./simulation";
import {
  equalPayments,
  monthlyRows,
  simulationCurrency,
  simulationProduct,
  simulationProducts,
  simulationSchedule,
} from "../../../tests/fixtures/loanSimulation";

const config = {
  baseUrl: "https://bank.invalid/fineract-provider/api/v1/self",
  tenantId: "synthetic-tenant",
};
const noWait = { sleep: vi.fn(async (_ms: number) => undefined), random: () => 0.5 };
afterEach(() => {
  resetNetworkActivity();
  noWait.sleep.mockClear();
  vi.useRealTimers();
});

const [fixed, fortnightly, free, monthly] = parseSimulationProducts(simulationProducts());
const ids = (data: unknown) => parseSimulationProducts(data).map((product) => product.id);
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );
/** The failure code and field, which is all a screen may read of a failure. */
const failed = async (promise: Promise<unknown>) => {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(SimulationError);
  expect(String((error as Error).message)).not.toContain("SECRET");
  const { code, field } = error as SimulationError;
  return field ? { code, field } : { code };
};

describe("SelfPublicLoanProductData adapter", () => {
  it("reads only what the screen shows and the terms it sends back", () => {
    expect(monthly).toEqual({
      id: 21,
      name: "Synthetic monthly loan",
      currency: { code: "MXN", decimalPlaces: 2 },
      principal: { default: 20000, min: 5000, max: 100000 },
      repayments: { default: 12, min: 6, max: 24 },
      rate: { perPeriod: 18, per: "year", annual: 18, method: "declining" },
      every: 1,
      frequency: "month",
      terms: {
        repaymentFrequencyType: 2,
        interestRateFrequencyType: 3,
        amortizationType: 1,
        interestType: 0,
        interestCalculationPeriodType: 1,
        transactionProcessingStrategyCode: "mifos-standard-strategy",
      },
    });
  });
  it("leaves out the loans it cannot simulate and sorts the others by name", () => {
    // Out: the one paid in tranches (25) and the one whose minimum is above its maximum (26).
    expect(ids(simulationProducts())).toEqual([22, 23, 24, 21]);
  });
  it("reads a limit the product does not have as no limit", () => {
    expect(free.principal).toEqual({ default: 1000 });
    expect(free.repayments).toEqual({ default: 10 });
    expect(fixed).toMatchObject({
      currency: { code: "MXN", decimalPlaces: 0 },
      principal: { default: 50000, min: 50000, max: 50000 },
      repayments: { default: 17, min: 17, max: 17 },
    });
  });
  it("reads the rate, what period it is for, and how often the payments come", () => {
    expect(fortnightly).toMatchObject({
      currency: { code: "KES", decimalPlaces: 2 },
      rate: { perPeriod: 3, per: "week", annual: 156, method: "flat" },
      every: 2,
      frequency: "week",
    });
    expect(free.rate).toEqual({ perPeriod: 0, per: "month", annual: 0, method: "declining" });
    const term = parseSimulationProducts([
      simulationProduct(1, { interestRatePerPeriodFrequencyType: 4, annualInterestRate: null }),
    ])[0];
    expect(term.rate).toEqual({ perPeriod: 18, per: "term", method: "declining" });
    expect(
      parseSimulationProducts([simulationProduct(2, { repaymentFrequencyType: 0 })])[0].frequency,
    ).toBe("day");
  });
  it("leaves out one loan it cannot verify, and keeps the others", () => {
    const broken: Record<string, unknown>[] = [
      { id: 0 },
      { id: "2" },
      { name: " " },
      { currencyCode: "mxn" },
      { currencyCode: null },
      { currencyDigits: 2.5 },
      { currencyDigits: -1 },
      { currencyDigits: 21 },
      { principal: 0 },
      { principal: "20000" },
      { principal: null },
      // The product's own value outside its own limits.
      { minPrincipal: 30000 },
      { maxPrincipal: 10000 },
      { minPrincipal: -1 },
      { maxPrincipal: Number.POSITIVE_INFINITY },
      { numberOfRepayments: 12.5 },
      { numberOfRepayments: 0 },
      { minNumberOfRepayments: 0 },
      { minNumberOfRepayments: 13 },
      { maxNumberOfRepayments: 11 },
      { repaymentEvery: 0 },
      { repaymentEvery: 1.5 },
      { repaymentFrequencyType: 4 },
      { repaymentFrequencyType: "2" },
      { repaymentFrequencyType: null },
      { interestRatePerPeriod: -1 },
      { interestRatePerPeriod: null },
      { interestRatePerPeriod: Number.NaN },
      { annualInterestRate: -1 },
      { annualInterestRate: "18" },
      { interestRatePerPeriodFrequencyType: 5 },
      { interestRatePerPeriodFrequencyType: undefined },
      { interestType: 2 },
      { amortizationType: 2 },
      { interestCalculationPeriodType: 2 },
      { transactionProcessingStrategyCode: " " },
      { multiDisburseLoan: true },
    ];
    for (const extra of broken)
      expect(
        ids([simulationProduct(1), simulationProduct(2, extra)]),
        JSON.stringify(extra),
      ).toEqual([1]);
    expect(ids([null, "loan", [], simulationProduct(1)])).toEqual([1]);
  });
  it("keeps the first of two loans with the same identifier", () => {
    const products = parseSimulationProducts([
      simulationProduct(1, { name: "Second by name" }),
      simulationProduct(1, { name: "First by name" }),
    ]);
    expect(products.map((product) => product.name)).toEqual(["Second by name"]);
  });
  it("refuses an answer that is not a list", () => {
    for (const data of [{ products: [] }, null, "[]"])
      expect(() => parseSimulationProducts(data), JSON.stringify(data)).toThrow(
        new SimulationError("malformed"),
      );
    expect(parseSimulationProducts([])).toEqual([]);
  });
});

describe("simulator input", () => {
  it("accepts what the product allows, limits included, with grouping commas", () => {
    expect(checkSimulationInput(monthly, { principal: " 20,000.50 ", repayments: " 12 " })).toEqual(
      { ok: true, principal: 20000.5, repayments: 12 },
    );
    expect(checkSimulationInput(monthly, { principal: "5000", repayments: "6" })).toMatchObject({
      ok: true,
    });
    expect(checkSimulationInput(monthly, { principal: "100000", repayments: "24" })).toMatchObject({
      ok: true,
    });
    expect(checkSimulationInput(fixed, { principal: "50,000", repayments: "17" })).toMatchObject({
      ok: true,
      principal: 50000,
    });
    // No limits: the institution decides.
    expect(checkSimulationInput(free, { principal: "999999999", repayments: "600" })).toMatchObject(
      { ok: true },
    );
  });
  it("names the first problem, in the order of the form", () => {
    const cases: [typeof monthly, string, string, string, string][] = [
      [monthly, "", "", "principal", "empty"],
      [monthly, "20 000", "12", "principal", "format"],
      [monthly, "-20000", "12", "principal", "format"],
      [monthly, "0.00", "12", "principal", "zero"],
      [monthly, "20000.505", "12", "principal", "decimals"],
      [fixed, "50000.5", "17", "principal", "decimals"],
      [monthly, "4999.99", "12", "principal", "min"],
      [monthly, "100000.01", "12", "principal", "max"],
      [fixed, "49999", "17", "principal", "min"],
      [monthly, "20000", " ", "repayments", "empty"],
      [monthly, "20000", "1.5", "repayments", "format"],
      [monthly, "20000", "-3", "repayments", "format"],
      [monthly, "20000", "1,000", "repayments", "format"],
      [free, "1000", "1234567", "repayments", "format"],
      [monthly, "20000", "00", "repayments", "zero"],
      [monthly, "20000", "5", "repayments", "min"],
      [monthly, "20000", "25", "repayments", "max"],
      [fixed, "50000", "18", "repayments", "max"],
    ];
    for (const [product, principal, repayments, field, kind] of cases)
      expect(
        checkSimulationInput(product, { principal, repayments }),
        `${product.id} ${principal} ${repayments}`,
      ).toEqual({ ok: false, problem: { field, kind } });
  });
});

describe("simulation request", () => {
  it("sends the product's own terms with the two values of the visitor, and never a client", () => {
    const body = simulationRequest(fortnightly, 15000, 12, "2026-12-02");
    expect(body).toEqual({
      productId: 23,
      principal: 15000,
      // 12 payments, one every 2 weeks.
      loanTermFrequency: 24,
      loanTermFrequencyType: 1,
      numberOfRepayments: 12,
      repaymentEvery: 2,
      repaymentFrequencyType: 1,
      interestRatePerPeriod: 3,
      interestRateFrequencyType: 1,
      amortizationType: 1,
      interestType: 1,
      interestCalculationPeriodType: 1,
      transactionProcessingStrategyCode: "mifos-standard-strategy",
      expectedDisbursementDate: "2026-12-02",
      submittedOnDate: "2026-12-02",
      dateFormat: "yyyy-MM-dd",
      locale: "en",
      loanType: "individual",
    });
    expect(body).not.toHaveProperty("clientId");
  });
});

describe("calculateLoanSchedule adapter", () => {
  it("reads the disbursement, the totals and each payment", () => {
    expect(parseSimulation(simulationSchedule(equalPayments), monthly)).toEqual({
      currency: { code: "MXN", decimalPlaces: 2 },
      termInDays: 90,
      disbursement: { date: "2026-12-02", amount: 3000 },
      totals: { principal: 3000, interest: 30, fees: 0, penalties: 0, repayment: 3030 },
      installments: [
        {
          number: 1,
          downPayment: false,
          from: "2026-12-02",
          due: "2027-01-02",
          principal: 990,
          interest: 20,
          fees: 0,
          penalties: 0,
          total: 1010,
          balance: 2010,
        },
        {
          number: 2,
          downPayment: false,
          from: "2027-01-02",
          due: "2027-02-02",
          principal: 1000,
          interest: 10,
          fees: 0,
          penalties: 0,
          total: 1010,
          balance: 1010,
        },
        {
          number: 3,
          downPayment: false,
          from: "2027-02-02",
          due: "2027-03-02",
          principal: 1010,
          interest: 0,
          fees: 0,
          penalties: 0,
          total: 1010,
          balance: 0,
        },
      ],
    });
  });
  it("marks a down payment due on the disbursement day, and refuses one without payments", () => {
    const simulation = parseSimulation(
      simulationSchedule(equalPayments, simulationCurrency(), { downPayment: 9000 }),
      monthly,
    );
    expect(simulation.disbursement).toEqual({ date: "2026-12-02", amount: 12000 });
    expect(
      simulation.installments.map(({ number, downPayment, due, total }) => [
        number,
        downPayment,
        due,
        total,
      ]),
    ).toEqual([
      [1, true, "2026-12-02", 9000],
      [2, false, "2027-01-02", 1010],
      [3, false, "2027-02-02", 1010],
      [4, false, "2027-03-02", 1010],
    ]);
    // Only a down payment: nothing left to pay in installments.
    const alone = simulationSchedule([], simulationCurrency(), { downPayment: 9000 });
    // A term of its own, so only the missing payments are refused.
    alone.loanTermInDays = 30;
    expect(() => parseSimulation(alone, monthly)).toThrow(new SimulationError("malformed"));
  });
  it("keeps the decimals of the currency of the answer, and the fees of each payment", () => {
    const simulation = parseSimulation(
      simulationSchedule([[1000, 0, 25]], simulationCurrency("MXN", 0)),
      fixed,
    );
    expect(simulation.currency).toEqual({ code: "MXN", decimalPlaces: 0 });
    expect(simulation.installments[0]).toMatchObject({ fees: 25, total: 1025 });
    expect(simulation.totals).toMatchObject({ fees: 25, repayment: 1025 });
  });
  it("reads fees, penalties and interest Fineract leaves out as zero", () => {
    const data = simulationSchedule();
    Object.assign(data, { totalFeeChargesCharged: null, totalPenaltyChargesCharged: undefined });
    // The last payment has no interest.
    Object.assign(data.periods[3], {
      feeChargesDue: null,
      penaltyChargesDue: undefined,
      interestDue: null,
    });
    const simulation = parseSimulation(data, monthly);
    expect(simulation.totals).toMatchObject({ fees: 0, penalties: 0 });
    expect(simulation.installments[2]).toMatchObject({ fees: 0, penalties: 0, interest: 0 });
  });
  it("takes amounts as equal within half the smallest unit of the currency", () => {
    // Cents that do not add up exactly in binary.
    expect(
      parseSimulation(simulationSchedule(monthlyRows(5000.5, 12)), monthly).installments,
    ).toHaveLength(12);
    const data = simulationSchedule();
    Object.assign(data.periods[1], { totalDueForPeriod: 1010.004 });
    expect(parseSimulation(data, monthly).installments[0].total).toBe(1010.004);
  });
  it("refuses a schedule for another amount or number of payments than the ones asked", () => {
    const asked = (principal: number, repayments: number) => () =>
      parseSimulation(simulationSchedule(), monthly, { principal, repayments });
    expect(asked(3000, 3)()).toHaveProperty("installments");
    expect(asked(3000.004, 3)()).toHaveProperty("installments");
    for (const [principal, repayments] of [
      [3000.01, 3],
      [2999.99, 3],
      [12000, 3],
      [3000, 4],
      [3000, 2],
    ])
      expect(asked(principal, repayments), `${principal} ${repayments}`).toThrow(
        new SimulationError("malformed"),
      );
    // A down payment is not one of the payments asked for.
    const down = simulationSchedule(equalPayments, simulationCurrency(), { downPayment: 9000 });
    expect(
      parseSimulation(down, monthly, { principal: 12000, repayments: 3 }).installments,
    ).toHaveLength(4);
    expect(() => parseSimulation(down, monthly, { principal: 12000, repayments: 4 })).toThrow(
      new SimulationError("malformed"),
    );
  });
  it("refuses a whole answer it cannot verify instead of guessing", () => {
    type Schedule = ReturnType<typeof simulationSchedule>;
    type Row = Record<string, unknown>;
    const row = (schedule: Schedule, index: number) => schedule.periods[index] as Row;
    const broken: [string, (schedule: Schedule) => void][] = [
      ["another currency", (s) => (s.currency = simulationCurrency("USD"))],
      ["no currency", (s) => Object.assign(s, { currency: null })],
      ["decimals", (s) => (s.currency.decimalPlaces = 1.5)],
      ["term", (s) => (s.loanTermInDays = 0)],
      ["no periods", (s) => Object.assign(s, { periods: undefined })],
      ["only the disbursement", (s) => s.periods.splice(1)],
      ["no disbursement", (s) => s.periods.shift()],
      ["numbered disbursement", (s) => (row(s, 0).period = 0)],
      ["nothing disbursed", (s) => (row(s, 0).principalDisbursed = 0)],
      ["disbursement date", (s) => (row(s, 0).dueDate = "2026-12-02")],
      ["a gap", (s) => (row(s, 2).period = 3)],
      ["a number as text", (s) => (row(s, 1).period = "1")],
      ["a row that is not one", (s) => (s.periods[2] = null as never)],
      ["an impossible date", (s) => (row(s, 2).dueDate = [2027, 2, 30])],
      ["a date as text", (s) => (row(s, 2).dueDate = "2027-02-02")],
      ["a date with a fourth part", (s) => (row(s, 1).dueDate = [2027, 1, 2, 0])],
      ["a down payment flag as text", (s) => (row(s, 1).downPaymentPeriod = "true")],
      ["no start", (s) => (row(s, 1).fromDate = undefined)],
      [
        "before the payment it follows",
        (s) => Object.assign(row(s, 2), { fromDate: [2026, 12, 10], dueDate: [2026, 12, 20] }),
      ],
      ["ends before it starts", (s) => (row(s, 3).fromDate = [2027, 3, 3])],
      ["negative principal", (s) => (row(s, 1).principalDue = -1)],
      ["interest as text", (s) => (row(s, 1).interestDue = "20")],
      ["no payment", (s) => (row(s, 1).totalDueForPeriod = null)],
      ["NaN balance", (s) => (row(s, 1).principalLoanBalanceOutstanding = Number.NaN)],
      // A missing balance is not nothing left to pay.
      ["no balance", (s) => (row(s, 1).principalLoanBalanceOutstanding = null)],
      // Not even on the last payment, where it would be zero: Fineract sends a zero as 0.
      ["no last balance", (s) => (row(s, 3).principalLoanBalanceOutstanding = null)],
      ["a total that is not its parts", (s) => (row(s, 1).totalDueForPeriod = 10)],
      ["fees left out of the total", (s) => (row(s, 1).feeChargesDue = 5)],
      ["penalties left out of the total", (s) => (row(s, 1).penaltyChargesDue = 5)],
      ["interest left out of the total", (s) => (row(s, 3).interestDue = 5)],
      [
        "a balance that does not go down by the principal",
        (s) => (row(s, 1).principalLoanBalanceOutstanding = 2000),
      ],
      ["a balance a cent off", (s) => (row(s, 2).principalLoanBalanceOutstanding = 1010.01)],
      ["no total", (s) => Object.assign(s, { totalRepaymentExpected: undefined })],
      ["no interest", (s) => Object.assign(s, { totalInterestCharged: null })],
      ["no principal", (s) => Object.assign(s, { totalPrincipalExpected: undefined })],
      ["negative fees", (s) => (s.totalFeeChargesCharged = -1)],
      // Every row and the summary agree, but 10 is never repaid.
      [
        "principal left unpaid",
        (s) => {
          Object.assign(row(s, 3), {
            principalDue: 1000,
            totalDueForPeriod: 1000,
            principalLoanBalanceOutstanding: 10,
          });
          Object.assign(s, { totalPrincipalExpected: 2990, totalRepaymentExpected: 3020 });
        },
      ],
      // A summary that is not the sum of the payments it sums up.
      ["a total principal that is not the sum", (s) => (s.totalPrincipalExpected = 2990)],
      ["a total interest that is not the sum", (s) => (s.totalInterestCharged = 0)],
      ["total fees that are not the sum", (s) => (s.totalFeeChargesCharged = 5)],
      ["total penalties that are not the sum", (s) => (s.totalPenaltyChargesCharged = 5)],
      ["a total to repay that is not the sum", (s) => (s.totalRepaymentExpected = 3000)],
    ];
    for (const [label, change] of broken) {
      const schedule = simulationSchedule();
      change(schedule);
      expect(() => parseSimulation(schedule, monthly), label).toThrow(
        new SimulationError("malformed"),
      );
    }
    expect(() => parseSimulation([], monthly)).toThrow(new SimulationError("malformed"));
  });
});

describe("simulation client", () => {
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  function setup(...answers: (Response | Error)[]) {
    const transport = vi.fn<typeof fetch>();
    for (const answer of answers)
      transport.mockImplementationOnce(async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      });
    const configuration = vi.fn(async () => config);
    const client = createLoanSimulationClient({
      configuration,
      transport,
      today: () => "2026-12-02",
      retry: { env: noWait },
    });
    return { transport, configuration, client };
  }
  const input = { principal: 3000, repayments: 3 };

  it("reads the loans with the tenant only: no credential and no cookie", async () => {
    const { transport, client } = setup(json(simulationProducts()));
    const signal = new AbortController().signal;
    expect((await client.products(signal)).map((product) => product.id)).toEqual([22, 23, 24, 21]);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe(`${config.baseUrl}/loans/simulate/products`);
    expect(init).toMatchObject({
      method: "GET",
      headers: { Accept: "application/json", "Fineract-Platform-TenantId": "synthetic-tenant" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    expect(init?.headers).toEqual({
      Accept: "application/json",
      "Fineract-Platform-TenantId": "synthetic-tenant",
    });
    expect(init?.body).toBeUndefined();
  });
  it("asks for the schedule with the command in the query and the product's terms", async () => {
    const { transport, client } = setup(json(simulationSchedule()));
    const simulation = await client.calculate(monthly, input);
    expect(simulation.installments).toHaveLength(3);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe(`${config.baseUrl}/loans/simulate?command=calculateLoanSchedule`);
    expect(init).toMatchObject({ method: "POST", credentials: "omit" });
    expect(init?.headers).toEqual({
      Accept: "application/json",
      "Fineract-Platform-TenantId": "synthetic-tenant",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual(
      simulationRequest(monthly, 3000, 3, "2026-12-02"),
    );
  });
  it("refuses a schedule in another currency than the loan's", async () => {
    const { client } = setup(json(simulationSchedule(equalPayments, simulationCurrency("USD"))));
    expect(await failed(client.calculate(monthly, input))).toEqual({ code: "malformed" });
  });
  it("refuses a schedule for other values than the ones it asked for", async () => {
    // The answer is for 3,000 in 3 payments.
    for (const asked of [
      { principal: 6000, repayments: 3 },
      { principal: 3000, repayments: 6 },
    ]) {
      const { client } = setup(json(simulationSchedule()));
      expect(await failed(client.calculate(monthly, asked)), JSON.stringify(asked)).toEqual({
        code: "malformed",
      });
    }
  });
  it("sends nothing for values that are not ones", async () => {
    const { transport, client } = setup();
    for (const principal of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(await failed(client.calculate(monthly, { principal, repayments: 3 }))).toEqual({
        code: "invalid",
        field: "principal",
      });
    for (const repayments of [0, 1.5, -2])
      expect(await failed(client.calculate(monthly, { principal: 3000, repayments }))).toEqual({
        code: "invalid",
        field: "repayments",
      });
    expect(transport).not.toHaveBeenCalled();
  });
  it("names the value the institution refused, the first in the order of the form", async () => {
    const refusal = (...names: string[]) =>
      json(
        {
          developerMessage: "SECRET_INTERNAL_STACK",
          errors: names.map((parameterName) => ({
            parameterName,
            defaultUserMessage: "SECRET",
          })),
        },
        400,
      );
    for (const [answer, field] of [
      [refusal("numberOfRepayments", "principal"), "principal"],
      [refusal("numberOfRepayments"), "repayments"],
      [refusal("loanTermFrequency"), "repayments"],
      [refusal("interestRateFrequencyType"), undefined],
      [json({ errors: "principal" }, 400), undefined],
      [new Response("<html>SECRET</html>", { status: 400 }), undefined],
      [json({ errors: [{ parameterName: "principal" }] }, 422), "principal"],
    ] as const) {
      const { transport, client } = setup(answer);
      expect(await failed(client.calculate(monthly, input))).toEqual(
        field ? { code: "invalid", field } : { code: "invalid" },
      );
      expect(transport).toHaveBeenCalledOnce();
    }
  });
  it("says when the loan is no longer offered", async () => {
    const { client } = setup(json({ developerMessage: "SECRET" }, 404));
    expect(await failed(client.calculate(monthly, input))).toEqual({ code: "missing" });
  });
  it("maps other answers and lost connections to safe failures", async () => {
    for (const [answer, code] of [
      [json({ developerMessage: "SECRET_INTERNAL_STACK" }, 500), "unavailable"],
      [json({ developerMessage: "SECRET" }, 404), "unavailable"],
      [json({ developerMessage: "SECRET" }, 401), "unavailable"],
      [json({ products: [] }), "malformed"],
      [new Response("<html>SECRET</html>"), "malformed"],
    ] as const) {
      const { client } = setup(answer);
      expect(await failed(client.products()), code).toEqual({ code });
    }
    const { client: calculation } = setup(json({ developerMessage: "SECRET" }, 500));
    expect(await failed(calculation.calculate(monthly, input))).toEqual({ code: "unavailable" });
    const { client: broken } = setup(json(null));
    expect(await failed(broken.calculate(monthly, input))).toEqual({ code: "malformed" });
  });
  it("tries a lost connection or a restarting service again, for both requests", async () => {
    const { transport, client } = setup(
      new Error("SECRET connection detail"),
      json({}, 503),
      json(simulationProducts()),
    );
    expect(await client.products()).toHaveLength(4);
    expect(transport).toHaveBeenCalledTimes(3);
    // The calculation saves nothing: repeating it is safe.
    const { transport: again, client: calculation } = setup(
      json({}, 503),
      json(simulationSchedule()),
    );
    expect((await calculation.calculate(monthly, input)).installments).toHaveLength(3);
    expect(again).toHaveBeenCalledTimes(2);
    expect(noWait.sleep).toHaveBeenCalledTimes(3);
  });
  it("gives up on a service that stays down, in plain words", async () => {
    const { transport, client } = setup(
      new Error("SECRET"),
      new Error("SECRET"),
      new Error("SECRET"),
      new Error("SECRET"),
    );
    expect(await failed(client.products())).toEqual({ code: "unavailable" });
    expect(transport).toHaveBeenCalledTimes(3);
  });
  it("says at once that there is no connection, without trying again", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { transport, client } = setup(new TypeError("Failed to fetch"), json([]));
    expect(await failed(client.products())).toEqual({ code: "offline" });
    expect(transport).toHaveBeenCalledOnce();
  });
  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    const client = createLoanSimulationClient({
      configuration: async () => config,
      transport,
      timeoutMs: 50,
      retry: { policy: { retries: 0 } },
    });
    const result = failed(client.products());
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toEqual({ code: "unavailable" });
  });
  it("stops at once when cancelled, and sends nothing when cancelled already", async () => {
    const transport = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    const client = createLoanSimulationClient({
      configuration: async () => config,
      transport,
      retry: { env: noWait },
    });
    const controller = new AbortController();
    const result = failed(client.calculate(monthly, input, controller.signal));
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    controller.abort();
    expect(await result).toEqual({ code: "cancelled" });
    expect(await failed(client.products(controller.signal))).toEqual({ code: "cancelled" });
    expect(transport).toHaveBeenCalledOnce();
  });
  it("makes no request when the site has no institution, or its settings cannot be read yet", async () => {
    for (const [error, code] of [
      [new SelfServiceConfigError("Self Service configuration is missing."), "notConfigured"],
      [new Error("anything else"), "notConfigured"],
      [new SelfServiceConfigError("restarting", true), "unavailable"],
    ] as const) {
      const transport = vi.fn<typeof fetch>();
      const client = createLoanSimulationClient({
        configuration: () => Promise.reject(error),
        transport,
      });
      expect(await failed(client.products()), code).toEqual({ code });
      expect(await failed(client.calculate(monthly, input)), code).toEqual({ code });
      expect(transport).not.toHaveBeenCalled();
    }
  });
});
