// Synthetic LoanAccountData shaped after GET /self/loans/{id} with its repayment schedule and
// transactions, never live data. Read on 2026-12-05 (`loanToday`): one payment is paid, one is
// overdue and one is still to come.
export const loanToday = "2026-12-05";
const mxn = {
  code: "MXN",
  name: "Mexican Peso",
  decimalPlaces: 2,
  displaySymbol: "$",
  nameCode: "currency.MXN",
  displayLabel: "Mexican Peso ($)",
};
const period = (
  number: number,
  from: number[],
  due: number[],
  [principal, interest, fees]: [number, number, number],
  balance: number,
  complete: boolean,
) => {
  const total = principal + interest + fees;
  return {
    period: number,
    fromDate: from,
    dueDate: due,
    complete,
    daysInPeriod: 30,
    principalOriginalDue: principal,
    principalDue: principal,
    principalPaid: complete ? principal : 0,
    principalOutstanding: complete ? 0 : principal,
    principalLoanBalanceOutstanding: balance,
    interestOriginalDue: interest,
    interestDue: interest,
    interestPaid: complete ? interest : 0,
    interestOutstanding: complete ? 0 : interest,
    feeChargesDue: fees,
    feeChargesPaid: complete ? fees : 0,
    feeChargesOutstanding: complete ? 0 : fees,
    penaltyChargesDue: 0,
    penaltyChargesOutstanding: 0,
    totalOriginalDueForPeriod: total,
    totalDueForPeriod: total,
    totalPaidForPeriod: complete ? total : 0,
    totalOutstandingForPeriod: complete ? 0 : total,
    totalOverdue: !complete && due[1] < 12 ? total : 0,
    obligationsMetOnDate: complete ? due : null,
    downPaymentPeriod: false,
  };
};
const transactionTypes = {
  disbursement: [1, "disbursement", "Disbursement"],
  repayment: [2, "repayment", "Repayment"],
  accrual: [10, "accrual", "Accrual"],
  waiveCharges: [9, "waiveCharges", "Waive loan charges"],
  newType: [99, "something.new", "Something new"],
} as const;
export const loanTransaction = (
  id: number,
  kind: keyof typeof transactionTypes,
  date: number[],
  [amount, principal, interest, fees]: [number, number, number, number],
  balance: number,
  extra: Record<string, unknown> = {},
) => {
  const [typeId, code, value] = transactionTypes[kind];
  return {
    id,
    officeId: 1,
    officeName: "Head Office",
    type: { id: typeId, code: `loanTransactionType.${code}`, value },
    date,
    currency: mxn,
    amount,
    netDisbursalAmount: kind === "disbursement" ? amount : null,
    principalPortion: principal,
    interestPortion: interest,
    feeChargesPortion: fees,
    penaltyChargesPortion: 0,
    overpaymentPortion: 0,
    outstandingLoanBalance: balance,
    submittedOnDate: date,
    manuallyReversed: false,
    ...extra,
  };
};

/** Loan 63 of client 9001: 12,000 MXN in three monthly payments, the second one overdue. */
export const loanDetails = (id = 63, extra: Record<string, unknown> = {}) => ({
  id,
  accountNo: String(id).padStart(9, "0"),
  externalId: null,
  clientId: 9001,
  clientName: "Synthetic Customer",
  loanProductId: 4,
  loanProductName: "Synthetic Late Loan",
  status: {
    id: 300,
    code: "loanStatusType.active",
    value: "Active",
    pendingApproval: false,
    waitingForDisbursal: false,
    active: true,
    closed: false,
  },
  loanType: { id: 1, code: "accountType.individual", value: "Individual" },
  currency: mxn,
  principal: 12000,
  approvedPrincipal: 12000,
  termFrequency: 3,
  termPeriodFrequencyType: {
    id: 2,
    code: "termFrequency.periodFrequencyType.months",
    value: "Months",
  },
  numberOfRepayments: 3,
  repaymentEvery: 1,
  repaymentFrequencyType: {
    id: 2,
    code: "repaymentFrequency.periodFrequencyType.months",
    value: "Months",
  },
  interestRatePerPeriod: 1,
  interestRateFrequencyType: {
    id: 2,
    code: "interestRateFrequency.periodFrequencyType.months",
    value: "Per month",
  },
  annualInterestRate: 12,
  inArrears: true,
  timeline: {
    submittedOnDate: [2026, 8, 20],
    approvedOnDate: [2026, 8, 25],
    expectedDisbursementDate: [2026, 9, 2],
    actualDisbursementDate: [2026, 9, 2],
    expectedMaturityDate: [2026, 12, 15],
  },
  summary: {
    currency: mxn,
    principalDisbursed: 12000,
    principalPaid: 4000,
    principalOutstanding: 8000,
    principalOverdue: 4000,
    interestCharged: 240,
    interestPaid: 120,
    interestOutstanding: 120,
    interestOverdue: 80,
    feeChargesCharged: 25,
    feeChargesPaid: 0,
    feeChargesOutstanding: 25,
    penaltyChargesCharged: 0,
    penaltyChargesOutstanding: 0,
    totalExpectedRepayment: 12265,
    totalRepayment: 4120,
    totalOutstanding: 8145,
    totalOverdue: 4105,
  },
  repaymentSchedule: {
    currency: mxn,
    loanTermInDays: 104,
    totalPrincipalDisbursed: 12000,
    periods: [
      {
        dueDate: [2026, 9, 2],
        principalDisbursed: 12000,
        principalLoanBalanceOutstanding: 12000,
        totalDueForPeriod: 0,
      },
      period(1, [2026, 9, 2], [2026, 10, 2], [4000, 120, 0], 8000, true),
      period(2, [2026, 10, 2], [2026, 11, 2], [4000, 80, 25], 4000, false),
      period(3, [2026, 11, 2], [2026, 12, 15], [4000, 40, 0], 0, false),
    ],
  },
  // In the server's order: oldest first.
  transactions: [
    loanTransaction(101, "disbursement", [2026, 9, 2], [12000, 12000, 0, 0], 12000),
    loanTransaction(102, "repayment", [2026, 10, 2], [4120, 4000, 120, 0], 8000),
    // Bookkeeping, and a payment that was undone: neither is shown.
    loanTransaction(103, "accrual", [2026, 10, 31], [80, 0, 80, 0], 8000),
    loanTransaction(104, "repayment", [2026, 11, 3], [100, 100, 0, 0], 7900, {
      manuallyReversed: true,
    }),
  ],
  delinquent: {
    pastDueDays: 33,
    nextPaymentDueDate: [2026, 11, 2],
    nextPaymentAmount: 4105,
    delinquentDays: 33,
    delinquentAmount: 4105,
  },
  ...extra,
});
