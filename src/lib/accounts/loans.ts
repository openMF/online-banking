import type { CustomerSession } from "../authentication/client";
import { positiveId, record } from "../savings/client";
import { AccountsError, readAccounts } from "./client";
import { amount, day, finite, malformed, text } from "./parse";

/**
 * The loans of the customer (US-E05-01), from `loanAccounts` of `GET /self/clients/{id}/accounts`,
 * and the next payment of an active one, from `delinquent` of `GET /self/loans/{id}`.
 */
export interface LoanSummary {
  id: number;
  accountNo: string;
  productName?: string;
  status: { id: number; code: string; value: string };
  currency: { code: string; decimalPlaces: number };
  /** The amount lent, or asked for while it is an application. */
  principal: number;
  /** What is still owed: only for a loan that was disbursed. */
  outstanding?: number;
  inArrears: boolean;
}
export interface ClientLoans {
  clientId: number;
  loans: LoanSummary[];
}
export interface NextPayment {
  /** `yyyy-MM-dd` */
  date: string;
  amount?: number;
}

// The code Fineract pairs with each status id (LoanStatus).
export const loanStatusCodes: Record<number, string> = {
  100: "submitted.and.pending.approval",
  200: "approved",
  300: "active",
  303: "transfer.in.progress",
  304: "transfer.on.hold",
  400: "withdrawn.by.client",
  500: "rejected",
  600: "closed.obligations.met",
  601: "closed.written.off",
  602: "closed.reschedule.outstanding.amount",
  700: "overpaid",
};
/** Disbursed and still running: these have a next payment. */
export const activeLoan = new Set([300, 303, 304]);
// Disbursed at some point, so they have a balance, even a zero one.
export const disbursedLoan = new Set([300, 303, 304, 600, 601, 602, 700]);
// Active first, then applications, then finished loans, then refused applications.
const statusRank: Record<number, number> = {
  300: 0,
  303: 0,
  304: 0,
  700: 0,
  100: 1,
  200: 1,
  600: 2,
  601: 2,
  602: 2,
  400: 3,
  500: 3,
};

/** An amount that cannot be negative; Fineract sends a zero as null. */
function owed(value: unknown): number {
  const result = amount(value);
  return result >= 0 ? result : malformed();
}

/** Adapter for core LoanAccountSummaryData, as listed by `GET /self/clients/{id}/accounts`. */
export function parseLoanAccount(data: unknown): LoanSummary {
  if (!record(data) || !positiveId(data.id) || !text(data.accountNo)) return malformed();
  const status = data.status;
  if (!record(status) || !positiveId(status.id) || !text(status.code) || !text(status.value))
    return malformed();
  // The id decides the label, the order and the balance: it must agree with its code.
  const known = loanStatusCodes[status.id];
  if (known && status.code !== `loanStatusType.${known}`) return malformed();
  const currency = data.currency;
  if (
    !record(currency) ||
    typeof currency.code !== "string" ||
    !/^[A-Z]{3}$/.test(currency.code) ||
    !Number.isInteger(currency.decimalPlaces) ||
    (currency.decimalPlaces as number) < 0 ||
    (currency.decimalPlaces as number) > 20
  )
    return malformed();
  if (data.inArrears != null && typeof data.inArrears !== "boolean") return malformed();
  const loan: LoanSummary = {
    id: data.id,
    accountNo: data.accountNo.trim(),
    productName: text(data.productName) ? data.productName.trim() : undefined,
    status: { id: status.id, code: status.code, value: status.value },
    currency: { code: currency.code, decimalPlaces: currency.decimalPlaces as number },
    principal: owed(data.originalLoan),
    inArrears: data.inArrears === true,
  };
  if (disbursedLoan.has(status.id)) loan.outstanding = owed(data.loanBalance);
  return loan;
}

export function parseLoanAccounts(data: unknown, clientId?: number): LoanSummary[] {
  if (!record(data)) return malformed();
  if (clientId != null && data.clientId != null && data.clientId !== clientId) return malformed();
  if (data.loanAccounts == null) return [];
  if (!Array.isArray(data.loanAccounts)) return malformed();
  const loans = data.loanAccounts.map((loan) => {
    if (clientId != null && record(loan) && loan.clientId != null && loan.clientId !== clientId)
      return malformed();
    return parseLoanAccount(loan);
  });
  if (new Set(loans.map((loan) => loan.id)).size !== loans.length) return malformed();
  // A stable sort keeps the server's order inside each group.
  return loans.sort((a, b) => (statusRank[a.status.id] ?? 4) - (statusRank[b.status.id] ?? 4));
}

/** The next payment of loan `loanId`, from Fineract's `delinquent`, or undefined when none is due. */
export function parseNextPayment(data: unknown, loanId: number): NextPayment | undefined {
  if (!record(data) || data.id !== loanId) return malformed();
  if (data.delinquent == null) return undefined;
  if (!record(data.delinquent)) return malformed();
  const date = day(data.delinquent.nextPaymentDueDate);
  if (!date) return undefined;
  const due = data.delinquent.nextPaymentAmount;
  if (due != null && (!finite(due) || due < 0)) return malformed();
  return due ? { date, amount: due } : { date };
}

/** Read only. Lists the loans of the clients linked to this login, never any other client's. */
export function createLoanAccountsClient(session: CustomerSession) {
  return {
    /** One request per linked client. Any failure fails the whole list: a partial one looks complete. */
    async listLoans(signal?: AbortSignal): Promise<ClientLoans[]> {
      // A client listed twice by the login is still read, and shown, once.
      const clients = [...new Set(session.identity.clients)];
      if (!clients.every(positiveId)) throw new AccountsError("denied");
      const results = await Promise.allSettled(
        clients.map(async (clientId) => ({
          clientId,
          loans: parseLoanAccounts(
            await readAccounts(session, `clients/${clientId}/accounts`, signal, {
              fields: "loanAccounts",
            }),
            clientId,
          ),
        })),
      );
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      // Every read is waited for: an expired session ends it, whichever client failed first.
      const expired = failures.find(
        (failure) => failure instanceof AccountsError && failure.code === "expired",
      );
      if (expired || failures.length) throw expired ?? failures[0];
      return results.map((result) => (result as PromiseFulfilledResult<ClientLoans>).value);
    },
    /**
     * The next payment of one loan. The plugin answers only for a loan of this login's clients,
     * and reads the whole loan whatever is asked: only what this needs is sent back.
     */
    async nextPayment(loanId: number, signal?: AbortSignal): Promise<NextPayment | undefined> {
      if (!positiveId(loanId)) throw new AccountsError("denied");
      return parseNextPayment(
        await readAccounts(session, `loans/${loanId}`, signal, { fields: "id,delinquent" }),
        loanId,
      );
    },
  };
}
export type LoanAccountsClient = ReturnType<typeof createLoanAccountsClient>;
