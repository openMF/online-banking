// Synthetic DTOs shaped after LoanAccountSummaryData in GET /self/clients/{id}/accounts and the
// `delinquent` CollectionData of GET /self/loans/{id}, never live data. Like Fineract, a zero
// balance is left out (null) instead of being sent as 0.
const statuses = {
  pending: [100, "submitted.and.pending.approval", "Submitted and pending approval"],
  approved: [200, "approved", "Approved"],
  active: [300, "active", "Active"],
  withdrawn: [400, "withdrawn.by.client", "Withdrawn by applicant"],
  rejected: [500, "rejected", "Rejected"],
  closed: [600, "closed.obligations.met", "Closed (obligations met)"],
  writtenOff: [601, "closed.written.off", "Closed (written off)"],
  overpaid: [700, "overpaid", "Overpaid"],
} as const;
export type LoanState = keyof typeof statuses;
export const loanAccount = (
  id: number,
  state: LoanState = "active",
  extra: Record<string, unknown> = {},
) => {
  const [statusId, code, value] = statuses[state];
  return {
    id,
    accountNo: String(id).padStart(9, "0"),
    productId: 4,
    productName: "Synthetic Loan",
    shortProductName: "SYL",
    status: {
      id: statusId,
      code: `loanStatusType.${code}`,
      value,
      pendingApproval: state === "pending",
      waitingForDisbursal: state === "approved",
      active: state === "active",
      closedObligationsMet: state === "closed",
      closedWrittenOff: state === "writtenOff",
      closedRescheduled: false,
      closed: state === "closed" || state === "writtenOff",
      overpaid: state === "overpaid",
    },
    currency: {
      code: "MXN",
      name: "Mexican Peso",
      decimalPlaces: 2,
      displaySymbol: "$",
      nameCode: "currency.MXN",
      displayLabel: "Mexican Peso ($)",
    },
    loanType: { id: 1, code: "accountType.individual", value: "Individual" },
    loanCycle: 1,
    timeline: { submittedOnDate: [2026, 10, 1] },
    inArrears: false,
    originalLoan: 12000,
    loanBalance: ["active", "overpaid"].includes(state) ? 9000 : null,
    amountPaid: ["active", "overpaid"].includes(state) ? 3000 : null,
    ...extra,
  };
};
/**
 * The answer for one client, in the server's order: a closed loan, an application, an active loan
 * in arrears, a rejected application and an active loan up to date. A second client gets an
 * `offset`, so its loans have their own ids.
 */
export const loanAccounts = (offset = 0) => ({
  loanAccounts: [
    loanAccount(61 + offset, "closed", { productName: "Synthetic Closed Loan" }),
    loanAccount(62 + offset, "pending", {
      productName: "Synthetic Application",
      originalLoan: 5000,
    }),
    loanAccount(63 + offset, "active", {
      productName: "Synthetic Late Loan",
      inArrears: true,
      originalLoan: 20000,
      loanBalance: 15000.5,
    }),
    loanAccount(64 + offset, "rejected", { productName: "Synthetic Rejected Loan" }),
    loanAccount(65 + offset, "active", { productName: "Synthetic Current Loan" }),
  ],
});
/** `delinquent` of GET /self/loans/{id}?fields=id,delinquent, as Fineract's CollectionData sends it. */
export const loanDelinquency = (
  id: number,
  next: [number, number, number] | null = [2027, 1, 2],
  nextAmount: number | null = 1010,
) => ({
  id,
  delinquent: {
    availableDisbursementAmount: 0,
    pastDueDays: 0,
    nextPaymentDueDate: next,
    nextPaymentAmount: nextAmount,
    delinquentDays: 0,
    delinquentAmount: 0,
    lastPaymentDate: [2026, 12, 2],
    lastPaymentAmount: 1010,
  },
});
