import { describe, expect, it, vi } from "vitest";
import { AuthenticationError, type CustomerSession } from "../authentication/client";
import { AccountsError } from "./client";
import {
  createLoanAccountsClient,
  parseLoanAccount,
  parseLoanAccounts,
  parseNextPayment,
} from "./loans";
import { loanAccount, loanAccounts, loanDelinquency } from "../../../tests/fixtures/loanAccounts";
import { login } from "../../../tests/fixtures/savings";

function setup(answer: (resource: string) => unknown = () => loanAccounts(), clients = [9001]) {
  const request = vi
    .fn<CustomerSession["request"]>()
    .mockImplementation(async (resource) => ({ status: 200, ok: true, data: answer(resource) }));
  const session: CustomerSession = {
    identity: { ...login, clients },
    expiresAt: Date.now() + 900000,
    logout: vi.fn(),
    request,
  };
  return { request, client: createLoanAccountsClient(session) };
}
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );
const malformed = new AccountsError("malformed");
const ids = (data: unknown) => parseLoanAccounts(data).map((loan) => loan.id);

describe("LoanAccountSummaryData adapter", () => {
  it("reads only what the list shows", () => {
    expect(parseLoanAccount(loanAccounts().loanAccounts[2])).toEqual({
      id: 63,
      accountNo: "000000063",
      productName: "Synthetic Late Loan",
      status: { id: 300, code: "loanStatusType.active", value: "Active" },
      currency: { code: "MXN", decimalPlaces: 2 },
      principal: 20000,
      outstanding: 15000.5,
      inArrears: true,
    });
  });
  it("lists active loans first, then applications, then finished ones, then refused ones", () => {
    // In the server's order: closed, application, active, rejected, active.
    expect(ids(loanAccounts())).toEqual([63, 65, 62, 61, 64]);
    expect(
      ids({
        loanAccounts: [
          loanAccount(1, "withdrawn"),
          loanAccount(2, "writtenOff"),
          loanAccount(3, "approved"),
          loanAccount(4, "overpaid"),
        ],
      }),
    ).toEqual([4, 3, 2, 1]);
  });
  it("gives a balance only to a loan that was disbursed, and reads a missing one as zero", () => {
    const balance = (state: Parameters<typeof loanAccount>[1], extra = {}) =>
      parseLoanAccount(loanAccount(1, state, extra)).outstanding;
    for (const state of ["pending", "approved", "withdrawn", "rejected"] as const)
      expect(balance(state, { loanBalance: 500 }), state).toBeUndefined();
    expect(balance("active")).toBe(9000);
    expect(balance("overpaid")).toBe(9000);
    expect(balance("closed")).toBe(0);
    expect(balance("writtenOff", { loanBalance: null })).toBe(0);
    expect(parseLoanAccount(loanAccount(1, "pending", { originalLoan: null })).principal).toBe(0);
  });
  it("keeps the name of the server for a status it does not know, and no product name if none", () => {
    const loan = parseLoanAccount(
      loanAccount(1, "active", {
        status: { id: 999, code: "loanStatusType.new", value: "New" },
        productName: " ",
      }),
    );
    expect(loan.status).toEqual({ id: 999, code: "loanStatusType.new", value: "New" });
    expect(loan.productName).toBeUndefined();
    expect(loan.outstanding).toBeUndefined();
  });
  it("refuses a whole list it cannot verify instead of guessing", () => {
    const broken: Record<string, unknown>[] = [
      { id: 0 },
      { id: "61" },
      { accountNo: " " },
      { status: null },
      { status: { id: 300, code: "loanStatusType.closed.obligations.met", value: "Active" } },
      { status: { id: 300, code: "loanStatusType.active", value: "" } },
      { currency: { code: "mxn", decimalPlaces: 2 } },
      { currency: { code: "MXN", decimalPlaces: 2.5 } },
      { currency: { code: "MXN", decimalPlaces: 21 } },
      { originalLoan: -1 },
      { originalLoan: "12000" },
      { loanBalance: -0.01 },
      { loanBalance: Number.NaN },
      { inArrears: "yes" },
      { clientId: 9002 },
    ];
    for (const extra of broken)
      expect(
        () =>
          parseLoanAccounts(
            { loanAccounts: [loanAccount(1), loanAccount(2, "active", extra)] },
            9001,
          ),
        JSON.stringify(extra),
      ).toThrow(malformed);
    expect(() => parseLoanAccounts({ loanAccounts: [loanAccount(1), loanAccount(1)] })).toThrow(
      malformed,
    );
    expect(() => parseLoanAccounts({ clientId: 9002, loanAccounts: [] }, 9001)).toThrow(malformed);
    expect(() => parseLoanAccounts({ loanAccounts: {} })).toThrow(malformed);
    expect(() => parseLoanAccounts([])).toThrow(malformed);
    expect(parseLoanAccounts({ clientId: 9001 }, 9001)).toEqual([]);
  });
});

describe("next payment adapter", () => {
  it("reads the date and amount of the next payment", () => {
    expect(parseNextPayment(loanDelinquency(63), 63)).toEqual({ date: "2027-01-02", amount: 1010 });
    expect(parseNextPayment(loanDelinquency(63, [2027, 1, 2], null), 63)).toEqual({
      date: "2027-01-02",
    });
    expect(parseNextPayment(loanDelinquency(63, [2027, 1, 2], 0), 63)).toEqual({
      date: "2027-01-02",
    });
  });
  it("says there is none when Fineract has no next payment", () => {
    expect(parseNextPayment(loanDelinquency(63, null, null), 63)).toBeUndefined();
    expect(parseNextPayment({ id: 63 }, 63)).toBeUndefined();
    expect(parseNextPayment({ id: 63, delinquent: null }, 63)).toBeUndefined();
  });
  it("refuses an answer for another loan, or one it cannot verify", () => {
    for (const data of [
      loanDelinquency(64),
      { delinquent: loanDelinquency(63).delinquent },
      { id: 63, delinquent: "none" },
      loanDelinquency(63, [2027, 2, 30]),
      { id: 63, delinquent: { nextPaymentDueDate: "2027-01-02" } },
      loanDelinquency(63, [2027, 1, 2], -5),
      loanDelinquency(63, [2027, 1, 2], Number.NaN),
      null,
    ])
      expect(() => parseNextPayment(data, 63), JSON.stringify(data)).toThrow(malformed);
  });
});

describe("loan accounts read", () => {
  it("asks for the loans of each linked client only, once each", async () => {
    const { request, client } = setup(
      (resource) => loanAccounts(resource.includes("9002") ? 100 : 0),
      [9001, 9002, 9001],
    );
    const signal = new AbortController().signal;
    const groups = await client.listLoans(signal);
    expect(groups.map((group) => [group.clientId, group.loans.length])).toEqual([
      [9001, 5],
      [9002, 5],
    ]);
    expect(request.mock.calls).toEqual([
      ["clients/9001/accounts", { method: "GET", signal, query: { fields: "loanAccounts" } }],
      ["clients/9002/accounts", { method: "GET", signal, query: { fields: "loanAccounts" } }],
    ]);
  });
  it("asks one loan for its next payment, and nothing else", async () => {
    const { request, client } = setup(() => loanDelinquency(63));
    const signal = new AbortController().signal;
    expect(await client.nextPayment(63, signal)).toEqual({ date: "2027-01-02", amount: 1010 });
    expect(request.mock.calls).toEqual([
      ["loans/63", { method: "GET", signal, query: { fields: "id,delinquent" } }],
    ]);
  });
  it("says the session expired whichever client's read fails first, and never lists part", async () => {
    // The first client fails at once; the second says the session expired later.
    const { request, client } = setup(undefined, [9001, 9002]);
    request.mockImplementation(async (resource) =>
      resource.includes("9001")
        ? { status: 500, ok: false, data: {} }
        : new Promise((done) => setTimeout(() => done({ status: 401, ok: false, data: {} }), 20)),
    );
    expect(await failure(client.listLoans())).toEqual(new AccountsError("expired"));
    // Without an expired session, one failure still fails the whole list.
    request.mockImplementation(async (resource) =>
      resource.includes("9001")
        ? { status: 200, ok: true, data: loanAccounts() }
        : { status: 500, ok: false, data: {} },
    );
    expect(await failure(client.listLoans())).toEqual(new AccountsError("unavailable"));
  });
  it("sends nothing for a client or a loan that is not one", async () => {
    const { request, client } = setup(undefined, [9001, 0]);
    expect(await failure(client.listLoans())).toEqual(new AccountsError("denied"));
    for (const id of [0, -1, Number.NaN, 2.5])
      expect(await failure(client.nextPayment(id)), String(id)).toEqual(
        new AccountsError("denied"),
      );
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
      [new AuthenticationError("expired"), "expired"],
    ] as const) {
      for (const read of ["list", "next"] as const) {
        const { request, client } = setup();
        if (answer instanceof Error) request.mockRejectedValue(answer);
        else request.mockResolvedValue(answer);
        const error = await failure(read === "list" ? client.listLoans() : client.nextPayment(63));
        expect(error, `${read} ${code}`).toEqual(new AccountsError(code));
        expect(String((error as Error).message)).not.toContain("SECRET");
      }
    }
  });
});
