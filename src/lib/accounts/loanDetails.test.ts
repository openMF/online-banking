import { describe, expect, it, vi } from "vitest";
import { AuthenticationError, type CustomerSession } from "../authentication/client";
import { AccountsError } from "./client";
import { createLoanDetailsClient, parseLoanDetails } from "./loanDetails";
import { loanDetails, loanToday, loanTransaction } from "../../../tests/fixtures/loanDetails";
import { login } from "../../../tests/fixtures/savings";

const malformed = new AccountsError("malformed");
const read = (data: unknown = loanDetails(), clients = [9001], id = 63) =>
  parseLoanDetails(data, clients, id, loanToday);
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );
function setup(answer: () => unknown = () => loanDetails()) {
  const request = vi
    .fn<CustomerSession["request"]>()
    .mockImplementation(async () => ({ status: 200, ok: true, data: answer() }));
  const session: CustomerSession = {
    identity: { ...login, clients: [9001] },
    expiresAt: Date.now() + 900000,
    logout: vi.fn(),
    request,
  };
  return { request, client: createLoanDetailsClient(session, () => loanToday) };
}

describe("LoanAccountData adapter", () => {
  it("reads the loan, its summary, its terms and its dates", () => {
    const { schedule, transactions, ...loan } = read();
    expect(loan).toEqual({
      id: 63,
      clientId: 9001,
      accountNo: "000000063",
      productName: "Synthetic Late Loan",
      status: { id: 300, code: "loanStatusType.active", value: "Active" },
      currency: { code: "MXN", decimalPlaces: 2 },
      inArrears: true,
      principal: 12000,
      summary: {
        disbursed: 12000,
        principalPaid: 4000,
        principalOutstanding: 8000,
        interestCharged: 240,
        interestOutstanding: 120,
        feesOutstanding: 25,
        totalPaid: 4120,
        totalOutstanding: 8145,
        totalOverdue: 4105,
      },
      rate: { perPeriod: 1, per: "month", annual: 12 },
      repayments: { count: 3, every: 1, frequency: "month" },
      dates: {
        submitted: "2026-08-20",
        approved: "2026-08-25",
        disbursed: "2026-09-02",
        maturity: "2026-12-15",
        closed: undefined,
      },
      nextPayment: { date: "2026-11-02", amount: 4105 },
    });
    expect(schedule).toHaveLength(3);
    expect(transactions).toHaveLength(2);
  });
  it("reads each payment of the schedule, and whether it is paid, overdue or still to come", () => {
    expect(read().schedule).toEqual([
      {
        number: 1,
        downPayment: false,
        due: "2026-10-02",
        principal: 4000,
        interest: 120,
        fees: 0,
        total: 4120,
        balance: 8000,
        state: "paid",
      },
      {
        number: 2,
        downPayment: false,
        due: "2026-11-02",
        principal: 4000,
        interest: 80,
        fees: 25,
        total: 4105,
        balance: 4000,
        state: "overdue",
      },
      {
        number: 3,
        downPayment: false,
        due: "2026-12-15",
        principal: 4000,
        interest: 40,
        fees: 0,
        total: 4040,
        balance: 0,
        state: "due",
      },
    ]);
    // Due today is not overdue yet.
    expect(parseLoanDetails(loanDetails(), [9001], 63, "2026-11-02").schedule[1].state).toBe("due");
  });
  it("lists the customer's transactions newest first, without bookkeeping or reversed ones", () => {
    expect(read().transactions).toEqual([
      {
        id: 102,
        type: { id: 2, value: "Repayment" },
        date: "2026-10-02",
        amount: 4120,
        principal: 4000,
        interest: 120,
        fees: 0,
        balance: 8000,
      },
      {
        id: 101,
        type: { id: 1, value: "Disbursement" },
        date: "2026-09-02",
        amount: 12000,
        principal: 12000,
        interest: 0,
        fees: 0,
        balance: 12000,
      },
    ]);
    // A type it does not know is shown with the server's word.
    const more = read(
      loanDetails(63, {
        transactions: [loanTransaction(105, "newType", [2026, 11, 5], [10, 0, 0, 10], 0)],
      }),
    ).transactions;
    expect(more[0].type).toEqual({ id: 99, value: "Something new" });
  });
  it("reads an application, which has no summary, schedule or transactions yet", () => {
    const application = read(
      loanDetails(62, {
        status: {
          id: 100,
          code: "loanStatusType.submitted.and.pending.approval",
          value: "Pending",
        },
        summary: null,
        repaymentSchedule: undefined,
        transactions: undefined,
        delinquent: null,
        inArrears: false,
      }),
      [9001],
      62,
    );
    expect(application).toMatchObject({ schedule: [], transactions: [], inArrears: false });
    expect(application.summary).toBeUndefined();
    expect(application.nextPayment).toBeUndefined();
  });
  it("shows no schedule for a loan that was not disbursed: it is only a proposal", () => {
    for (const status of [
      { id: 100, code: "loanStatusType.submitted.and.pending.approval", value: "Pending" },
      { id: 200, code: "loanStatusType.approved", value: "Approved" },
      { id: 500, code: "loanStatusType.rejected", value: "Rejected" },
    ])
      expect(read(loanDetails(63, { status })).schedule, status.code).toEqual([]);
    for (const status of [
      { id: 600, code: "loanStatusType.closed.obligations.met", value: "Closed" },
      { id: 700, code: "loanStatusType.overpaid", value: "Overpaid" },
    ])
      expect(read(loanDetails(63, { status })).schedule, status.code).toHaveLength(3);
  });
  it("takes a payment as its parts within half the smallest unit of the currency, the half included", () => {
    // A currency without decimals: half a unit is 0.5.
    const withInterest = (interest: number) => {
      const data = loanDetails(63, { currency: { code: "MXN", decimalPlaces: 0 } });
      Object.assign(data.repaymentSchedule.periods[1], { interestDue: interest });
      return data;
    };
    expect(read(withInterest(120.5)).schedule[0].interest).toBe(120.5);
    expect(() => read(withInterest(120.6))).toThrow(malformed);
  });
  it("refuses a summary without the amounts it always shows, and keeps a zero sent as 0", () => {
    for (const key of [
      "totalOutstanding",
      "totalRepayment",
      "principalDisbursed",
      "interestOutstanding",
    ]) {
      const summary: Record<string, unknown> = { ...loanDetails().summary };
      delete summary[key];
      expect(() => read(loanDetails(63, { summary })), key).toThrow(malformed);
    }
    const paidOff = read(
      loanDetails(63, { summary: { ...loanDetails().summary, totalOutstanding: 0 } }),
    );
    expect(paidOff.summary!.totalOutstanding).toBe(0);
  });
  it("refuses a loan of another client, another loan, or an answer it cannot verify", () => {
    expect(() => read(loanDetails(), [9002])).toThrow(malformed);
    // Another loan, even without a next payment that would give it away.
    expect(() => read(loanDetails(64, { delinquent: null }))).toThrow(malformed);
    const schedule = (change: (periods: Record<string, unknown>[]) => void) => {
      const data = loanDetails();
      change(data.repaymentSchedule.periods as Record<string, unknown>[]);
      return data;
    };
    const broken: [string, unknown][] = [
      ["no account number", loanDetails(63, { accountNo: " " })],
      ["no client", loanDetails(63, { clientId: null })],
      [
        "status code",
        loanDetails(63, {
          status: { id: 300, code: "loanStatusType.closed.obligations.met", value: "Active" },
        }),
      ],
      ["currency", loanDetails(63, { currency: { code: "mxn", decimalPlaces: 2 } })],
      ["arrears", loanDetails(63, { inArrears: "yes" })],
      ["principal", loanDetails(63, { principal: -1 })],
      ["summary", loanDetails(63, { summary: "none" })],
      ["summary amount", loanDetails(63, { summary: { totalOutstanding: -5 } })],
      ["rate", loanDetails(63, { interestRatePerPeriod: -1 })],
      ["rate period", loanDetails(63, { interestRateFrequencyType: { id: 9 } })],
      ["rate without period", loanDetails(63, { interestRateFrequencyType: null })],
      ["repayments", loanDetails(63, { numberOfRepayments: 0 })],
      ["repayment frequency", loanDetails(63, { repaymentFrequencyType: { id: 4 } })],
      ["timeline", loanDetails(63, { timeline: [] })],
      ["date", loanDetails(63, { timeline: { submittedOnDate: [2026, 2, 30] } })],
      ["schedule", loanDetails(63, { repaymentSchedule: { periods: {} } })],
      [
        "schedule currency",
        loanDetails(63, { repaymentSchedule: { currency: { code: "USD" }, periods: [] } }),
      ],
      ["a gap", schedule((rows) => (rows[2].period = 3))],
      ["out of order", schedule((rows) => (rows[3].dueDate = [2026, 10, 1]))],
      ["a total that is not its parts", schedule((rows) => (rows[1].totalDueForPeriod = 10))],
      ["a negative amount", schedule((rows) => (rows[1].interestDue = -1))],
      ["complete as text", schedule((rows) => (rows[1].complete = "yes"))],
      ["down payment as text", schedule((rows) => (rows[1].downPaymentPeriod = "no"))],
      ["a disbursement without a date", schedule((rows) => (rows[0].dueDate = null))],
      // A payment that lost its number, last of all so no later number gives it away.
      ["the last payment without a number", schedule((rows) => (rows[3].period = null))],
      ["a disbursement with nothing lent", schedule((rows) => (rows[0].principalDisbursed = 0))],
      ["transactions", loanDetails(63, { transactions: {} })],
      [
        "a transaction id",
        loanDetails(63, {
          transactions: [loanTransaction(0, "repayment", [2026, 10, 2], [1, 1, 0, 0], 0)],
        }),
      ],
      [
        "a transaction type",
        loanDetails(63, {
          transactions: [
            {
              ...loanTransaction(5, "repayment", [2026, 10, 2], [1, 1, 0, 0], 0),
              type: { id: 2, code: "loanTransactionType.disbursement", value: "Repayment" },
            },
          ],
        }),
      ],
      [
        "a transaction date",
        loanDetails(63, {
          transactions: [loanTransaction(5, "repayment", [2026, 13, 2], [1, 1, 0, 0], 0)],
        }),
      ],
      [
        "a transaction amount",
        loanDetails(63, {
          transactions: [loanTransaction(5, "repayment", [2026, 10, 2], [-1, 0, 0, 0], 0)],
        }),
      ],
      [
        "a transaction currency",
        loanDetails(63, {
          transactions: [
            {
              ...loanTransaction(5, "repayment", [2026, 10, 2], [1, 1, 0, 0], 0),
              currency: { code: "USD" },
            },
          ],
        }),
      ],
      [
        "reversed as text",
        loanDetails(63, {
          transactions: [
            loanTransaction(5, "repayment", [2026, 10, 2], [1, 1, 0, 0], 0, {
              manuallyReversed: "no",
            }),
          ],
        }),
      ],
      [
        "the same transaction twice",
        loanDetails(63, {
          transactions: [
            loanTransaction(5, "repayment", [2026, 10, 2], [1, 1, 0, 0], 0),
            loanTransaction(5, "repayment", [2026, 10, 3], [1, 1, 0, 0], 0),
          ],
        }),
      ],
      ["next payment", loanDetails(63, { delinquent: { nextPaymentDueDate: "2026-11-02" } })],
    ];
    for (const [label, data] of broken) expect(() => read(data), label).toThrow(malformed);
  });
});

describe("loan details read", () => {
  it("asks the loan for its schedule and transactions", async () => {
    const { request, client } = setup();
    const signal = new AbortController().signal;
    expect((await client.details(63, signal)).schedule).toHaveLength(3);
    expect(request.mock.calls).toEqual([
      [
        "loans/63",
        { method: "GET", signal, query: { associations: "repaymentSchedule,transactions" } },
      ],
    ]);
  });
  it("sends nothing for a loan that is not one", async () => {
    const { request, client } = setup();
    for (const id of [0, -1, Number.NaN, 2.5])
      expect(await failure(client.details(id)), String(id)).toEqual(new AccountsError("denied"));
    expect(request).not.toHaveBeenCalled();
  });
  it("maps server answers and lost connections to safe failures", async () => {
    for (const [answer, code] of [
      [{ status: 401, ok: false, data: {} }, "expired"],
      [{ status: 403, ok: false, data: { developerMessage: "SECRET_INTERNAL_STACK" } }, "denied"],
      [{ status: 404, ok: false, data: { developerMessage: "SECRET_INTERNAL_STACK" } }, "denied"],
      [
        { status: 500, ok: false, data: { developerMessage: "SECRET_INTERNAL_STACK" } },
        "unavailable",
      ],
      [new AuthenticationError("offline"), "offline"],
    ] as const) {
      const { request, client } = setup();
      if (answer instanceof Error) request.mockRejectedValue(answer);
      else request.mockResolvedValue(answer);
      const error = await failure(client.details(63));
      expect(error, code).toEqual(new AccountsError(code));
      expect(String((error as Error).message)).not.toContain("SECRET");
    }
  });
});
