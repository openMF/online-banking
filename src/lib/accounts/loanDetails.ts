import type { CustomerSession } from "../authentication/client";
import type { Period, RatePeriod } from "../loans/simulation";
import { positiveId, record } from "../savings/client";
import { todayIso } from "../transfers";
import { AccountsError, readAccounts } from "./client";
import { disbursedLoan, loanStatusCodes, parseNextPayment, type NextPayment } from "./loans";
import { amount, day, finite, malformed, text } from "./parse";

/**
 * One loan of the signed-in customer (US-E05-02): its summary, repayment schedule and
 * transactions, from `GET /self/loans/{id}`. Its charges and guarantors have their own reads.
 */
export interface LoanPeriod {
  /** Fineract's period number, a down payment included. */
  number: number;
  downPayment: boolean;
  /** `yyyy-MM-dd` */
  due: string;
  principal: number;
  interest: number;
  /** Fees and penalties together. */
  fees: number;
  total: number;
  /** The principal still owed after it. */
  balance: number;
  state: "paid" | "overdue" | "due";
}
export interface LoanTransaction {
  id: number;
  /** A type the customer is shown; bookkeeping ones (accruals…) are left out. */
  type: { id: number; value: string };
  /** `yyyy-MM-dd` */
  date: string;
  amount: number;
  principal: number;
  interest: number;
  /** Fees and penalties together. */
  fees: number;
  /** What is still owed after it. */
  balance: number;
}
export interface LoanDetails {
  id: number;
  clientId: number;
  accountNo: string;
  productName?: string;
  status: { id: number; code: string; value: string };
  currency: { code: string; decimalPlaces: number };
  inArrears: boolean;
  /** The amount lent, or asked for while it is an application. */
  principal: number;
  /** Only once it was disbursed. */
  summary?: {
    disbursed: number;
    principalPaid: number;
    principalOutstanding: number;
    interestCharged: number;
    interestOutstanding: number;
    /** Fees and penalties still owed. */
    feesOutstanding: number;
    totalPaid: number;
    totalOutstanding: number;
    totalOverdue: number;
  };
  rate?: { perPeriod: number; per: RatePeriod; annual?: number };
  repayments?: { count: number; every: number; frequency: Period };
  dates: {
    submitted?: string;
    approved?: string;
    disbursed?: string;
    maturity?: string;
    closed?: string;
  };
  nextPayment?: NextPayment;
  schedule: LoanPeriod[];
  /** Newest first. */
  transactions: LoanTransaction[];
}

const periods: Record<number, Period> = { 0: "day", 1: "week", 2: "month", 3: "year" };
const ratePeriods: Record<number, RatePeriod> = { ...periods, 4: "term" };
/**
 * The transaction types a customer is shown, with the code Fineract pairs with each id. Accruals,
 * income postings and amortizations are bookkeeping: they are left out.
 */
const shownTransactions: Record<number, string> = {
  1: "disbursement",
  2: "repayment",
  4: "waiver",
  5: "repaymentAtDisbursement",
  6: "writeOff",
  8: "recoveryRepayment",
  9: "waiveCharges",
  16: "refund",
  17: "chargePayment",
  18: "refund",
  20: "creditBalanceRefund",
  21: "merchantIssuedRefund",
  22: "payoutRefund",
  23: "goodwillCredit",
  24: "chargeRefund",
  25: "chargeback",
  26: "chargeAdjustment",
  27: "chargeOff",
  28: "downPayment",
  31: "interestPaymentWaiver",
  33: "interestRefund",
};
const bookkeeping = new Set([10, 19, 32, 34, 36, 39, 42, 43]);

/** An amount that cannot be negative. Fineract may send a zero as null, unless it is `required`. */
const owed = (value: unknown, required = false): number => {
  if (value == null && required) return malformed();
  const result = amount(value);
  return result >= 0 ? result : malformed();
};
/** An enum of Fineract ({id, code, value}) as one of `table`, or undefined when it has none. */
function option<T>(value: unknown, table: Record<number, T>): T | undefined {
  if (value == null) return undefined;
  if (!record(value) || !Number.isInteger(value.id)) return malformed();
  return Object.prototype.hasOwnProperty.call(table, value.id as number)
    ? table[value.id as number]
    : malformed();
}

function parseSchedule(data: unknown, currency: LoanDetails["currency"], today: string) {
  if (data == null) return [];
  if (!record(data)) return malformed();
  if (data.currency != null && (!record(data.currency) || data.currency.code !== currency.code))
    return malformed();
  if (!Array.isArray(data.periods)) return malformed();
  const half = 0.5 * 10 ** -currency.decimalPlaces;
  const schedule: LoanPeriod[] = [];
  for (const row of data.periods as unknown[]) {
    if (!record(row)) return malformed();
    // A disbursement has no number: it is not a payment.
    // A disbursement has no number and is not a payment. A row without a number that is not one
    // is a payment that lost it: refused, never dropped.
    if (row.period == null) {
      const lent = row.principalDisbursed;
      if (!day(row.dueDate) || !finite(lent) || lent <= 0) return malformed();
      continue;
    }
    if (row.period !== schedule.length + 1) return malformed();
    if (row.downPaymentPeriod != null && typeof row.downPaymentPeriod !== "boolean")
      return malformed();
    if (row.complete != null && typeof row.complete !== "boolean") return malformed();
    const due = day(row.dueDate);
    if (!due || (schedule.length > 0 && due < schedule[schedule.length - 1].due))
      return malformed();
    const principal = owed(row.principalDue);
    const interest = owed(row.interestDue);
    const fees = owed(row.feeChargesDue) + owed(row.penaltyChargesDue);
    const total = owed(row.totalDueForPeriod);
    // A payment is its parts.
    if (Math.abs(principal + interest + fees - total) > half) return malformed();
    schedule.push({
      number: row.period,
      downPayment: row.downPaymentPeriod === true,
      due,
      principal,
      interest,
      fees,
      total,
      balance: owed(row.principalLoanBalanceOutstanding),
      state: row.complete === true ? "paid" : due < today ? "overdue" : "due",
    });
  }
  return schedule;
}

function parseTransactions(data: unknown, currency: LoanDetails["currency"]) {
  if (data == null) return [];
  if (!Array.isArray(data)) return malformed();
  const transactions: LoanTransaction[] = [];
  for (const row of data as unknown[]) {
    if (!record(row) || !positiveId(row.id)) return malformed();
    const type = row.type;
    if (!record(type) || !positiveId(type.id) || !text(type.code) || !text(type.value))
      return malformed();
    const known = shownTransactions[type.id];
    if (known && type.code !== `loanTransactionType.${known}`) return malformed();
    if (row.manuallyReversed != null && typeof row.manuallyReversed !== "boolean")
      return malformed();
    if (row.currency != null && (!record(row.currency) || row.currency.code !== currency.code))
      return malformed();
    const date = day(row.date);
    if (!date) return malformed();
    const transaction: LoanTransaction = {
      id: row.id,
      type: { id: type.id, value: type.value },
      date,
      amount: owed(row.amount),
      principal: owed(row.principalPortion),
      interest: owed(row.interestPortion),
      fees: owed(row.feeChargesPortion) + owed(row.penaltyChargesPortion),
      balance: owed(row.outstandingLoanBalance),
    };
    // Reversed ones did not happen; bookkeeping ones are not the customer's.
    if (row.manuallyReversed === true || bookkeeping.has(type.id)) continue;
    transactions.push(transaction);
  }
  if (new Set(transactions.map((transaction) => transaction.id)).size !== transactions.length)
    return malformed();
  // Newest first; the later id first on the same day.
  return transactions.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
}

/** Adapter for core LoanAccountData of loan `loanId`, which must belong to one of `clients`. */
export function parseLoanDetails(
  data: unknown,
  clients: readonly number[],
  loanId: number,
  today: string,
): LoanDetails {
  if (!record(data) || data.id !== loanId || !text(data.accountNo)) return malformed();
  if (!positiveId(data.clientId) || !clients.includes(data.clientId)) return malformed();
  const status = data.status;
  if (!record(status) || !positiveId(status.id) || !text(status.code) || !text(status.value))
    return malformed();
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
  const money = { code: currency.code, decimalPlaces: currency.decimalPlaces as number };
  const timeline: Record<string, unknown> =
    data.timeline == null ? {} : record(data.timeline) ? data.timeline : malformed();
  const details: LoanDetails = {
    id: data.id,
    clientId: data.clientId,
    accountNo: data.accountNo.trim(),
    productName: text(data.loanProductName) ? data.loanProductName.trim() : undefined,
    status: { id: status.id, code: status.code, value: status.value },
    currency: money,
    inArrears: data.inArrears === true,
    principal: owed(data.principal),
    dates: {
      submitted: day(timeline.submittedOnDate),
      approved: day(timeline.approvedOnDate),
      disbursed: day(timeline.actualDisbursementDate),
      maturity: day(timeline.expectedMaturityDate),
      closed: day(timeline.closedOnDate),
    },
    // An application's schedule is only a proposal until the loan is disbursed: none is shown.
    schedule: disbursedLoan.has(status.id)
      ? parseSchedule(data.repaymentSchedule, money, today)
      : [],
    transactions: parseTransactions(data.transactions, money),
  };
  const summary = data.summary;
  if (summary != null) {
    if (!record(summary)) return malformed();
    details.summary = {
      disbursed: owed(summary.principalDisbursed, true),
      principalPaid: owed(summary.principalPaid),
      principalOutstanding: owed(summary.principalOutstanding),
      interestCharged: owed(summary.interestCharged),
      interestOutstanding: owed(summary.interestOutstanding, true),
      feesOutstanding:
        owed(summary.feeChargesOutstanding) + owed(summary.penaltyChargesOutstanding),
      totalPaid: owed(summary.totalRepayment, true),
      totalOutstanding: owed(summary.totalOutstanding, true),
      totalOverdue: owed(summary.totalOverdue),
    };
  }
  const rate = data.interestRatePerPeriod;
  const per = option(data.interestRateFrequencyType, ratePeriods);
  if (rate != null) {
    if (!finite(rate) || rate < 0 || !per) return malformed();
    const annual = data.annualInterestRate;
    if (annual != null && (!finite(annual) || annual < 0)) return malformed();
    details.rate = { perPeriod: rate, per, ...(annual != null && { annual: annual as number }) };
  }
  const frequency = option(data.repaymentFrequencyType, periods);
  if (data.numberOfRepayments != null) {
    if (!positiveId(data.numberOfRepayments) || !positiveId(data.repaymentEvery) || !frequency)
      return malformed();
    details.repayments = {
      count: data.numberOfRepayments,
      every: data.repaymentEvery,
      frequency,
    };
  }
  // The same next payment the list shows, from Fineract's collection data.
  if (data.delinquent != null) details.nextPayment = parseNextPayment(data, loanId);
  return details;
}

/** Read only. One loan of this login's clients. */
export function createLoanDetailsClient(
  session: CustomerSession,
  today: () => string = () => todayIso(),
) {
  return {
    async details(loanId: number, signal?: AbortSignal): Promise<LoanDetails> {
      if (!positiveId(loanId)) throw new AccountsError("denied");
      return parseLoanDetails(
        await readAccounts(session, `loans/${loanId}`, signal, {
          associations: "repaymentSchedule,transactions",
        }),
        session.identity.clients,
        loanId,
        today(),
      );
    },
  };
}
export type LoanDetailsClient = ReturnType<typeof createLoanDetailsClient>;
