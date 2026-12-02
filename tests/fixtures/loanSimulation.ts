// Synthetic SelfPublicLoanProductData and calculateLoanSchedule answers, shaped after
// /v1/self/loans/simulate on the plugin, never live data. Like the plugin (GSON with
// serializeNulls), a product sends every field, with null for a limit it does not have.
export const simulationProduct = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Synthetic loan ${id}`,
  shortName: `SL${id}`,
  description: null,
  currencyCode: "MXN",
  currencyName: "Mexican Peso",
  currencyDisplaySymbol: "$",
  currencyDigits: 2,
  currencyInMultiplesOf: null,
  principal: 20000.0,
  minPrincipal: 5000.0,
  maxPrincipal: 100000.0,
  interestRatePerPeriod: 18.0,
  minInterestRatePerPeriod: 0.0,
  maxInterestRatePerPeriod: 30.0,
  annualInterestRate: 18.0,
  interestRatePerPeriodFrequencyType: 3,
  interestType: 0,
  interestCalculationPeriodType: 1,
  numberOfRepayments: 12,
  minNumberOfRepayments: 6,
  maxNumberOfRepayments: 24,
  repaymentEvery: 1,
  repaymentFrequencyType: 2,
  amortizationType: 1,
  transactionProcessingStrategyCode: "mifos-standard-strategy",
  transactionProcessingStrategyName: "Penalties, Fees, Interest, Principal order",
  daysInMonthType: 30,
  daysInYearType: 360,
  multiDisburseLoan: false,
  accountingType: 1,
  inArrearsTolerance: null,
  startDate: null,
  closeDate: null,
  ...extra,
});

/**
 * In the server's order: a fortnightly flat-rate loan with a weekly rate, a monthly loan with
 * limits, a loan paid in tranches, a loan with a fixed amount and number of payments, a loan whose
 * limits cannot hold, and an interest-free loan with no limits. Only four can be simulated.
 */
export const simulationProducts = () => [
  simulationProduct(23, {
    name: "Synthetic fortnightly loan",
    currencyCode: "KES",
    currencyName: "Kenyan Shilling",
    currencyDisplaySymbol: "KSh",
    principal: 15000.0,
    minPrincipal: 2000.0,
    maxPrincipal: 500000.0,
    interestRatePerPeriod: 3.0,
    annualInterestRate: 156.0,
    interestRatePerPeriodFrequencyType: 1,
    interestType: 1,
    minNumberOfRepayments: 1,
    maxNumberOfRepayments: 36,
    repaymentEvery: 2,
    repaymentFrequencyType: 1,
  }),
  simulationProduct(21, { name: "Synthetic monthly loan" }),
  simulationProduct(25, { name: "Synthetic tranche loan", multiDisburseLoan: true }),
  simulationProduct(22, {
    name: "Synthetic fixed loan",
    currencyDigits: 0,
    principal: 50000.0,
    minPrincipal: 50000.0,
    maxPrincipal: 50000.0,
    interestRatePerPeriod: 6.65,
    annualInterestRate: 6.65,
    numberOfRepayments: 17,
    minNumberOfRepayments: 17,
    maxNumberOfRepayments: 17,
  }),
  simulationProduct(26, {
    name: "Synthetic impossible loan",
    minPrincipal: 10000.0,
    maxPrincipal: 5000.0,
  }),
  simulationProduct(24, {
    name: "Synthetic interest-free loan",
    principal: 1000.0,
    minPrincipal: null,
    maxPrincipal: null,
    interestRatePerPeriod: 0.0,
    annualInterestRate: 0.0,
    interestRatePerPeriodFrequencyType: 2,
    numberOfRepayments: 10,
    minNumberOfRepayments: null,
    maxNumberOfRepayments: null,
  }),
];

export const simulationCurrency = (code = "MXN", decimalPlaces = 2) => ({
  code,
  name: `Synthetic ${code}`,
  decimalPlaces,
  displaySymbol: "$",
  nameCode: `currency.${code}`,
  displayLabel: `Synthetic ${code} ($)`,
});

/** [principal, interest, fees?] of each payment. */
export type ScheduleRow = [number, number, number?];
/** Three payments of 1,010: the same every time. */
export const equalPayments: ScheduleRow[] = [
  [990, 20],
  [1000, 10],
  [1010, 0],
];
/** 1,010 twice, then 1,015. */
export const lastPaymentDiffers: ScheduleRow[] = [
  [990, 20],
  [1000, 10],
  [1010, 5],
];
/** 1,030, 1,020, 1,010: the interest goes down with the balance. */
export const decreasingPayments: ScheduleRow[] = [
  [1000, 30],
  [1000, 20],
  [1000, 10],
];
/** `count` monthly payments of `principal`, with 1 % interest on what is still owed. */
export function monthlyRows(principal: number, count: number): ScheduleRow[] {
  const part = Math.floor(principal / count);
  let balance = principal;
  return Array.from({ length: count }, (_, index) => {
    const paid = index === count - 1 ? balance : part;
    const interest = Math.round(balance) / 100;
    balance -= paid;
    return [paid, interest];
  });
}

/** What a faked bank answers to a calculation: a schedule in the loan's currency, for its values. */
export function scheduleFor(body: {
  productId: number;
  principal: number;
  numberOfRepayments: number;
}) {
  const product = simulationProducts().find((candidate) => candidate.id === body.productId);
  if (!product) throw new Error(`Unknown synthetic loan ${body.productId}`);
  return simulationSchedule(
    monthlyRows(body.principal, body.numberOfRepayments),
    simulationCurrency(product.currencyCode, product.currencyDigits),
  );
}

/** Payment `index` falls on the 2nd of the month, `index` months after 2 December 2026. */
const monthAfter = (index: number) => [
  2026 + Math.floor((11 + index) / 12),
  ((11 + index) % 12) + 1,
  2,
];

/**
 * A calculateLoanSchedule answer: the disbursement first, without a number, then each payment.
 * With a `downPayment`, like a product that asks for one: a first period marked downPaymentPeriod,
 * due on the disbursement day, without interest, and the payments numbered after it.
 */
export function simulationSchedule(
  rows: ScheduleRow[] = equalPayments,
  currency = simulationCurrency(),
  { downPayment = 0 } = {},
) {
  const principal = rows.reduce((sum, [paid]) => sum + paid, downPayment);
  const interest = rows.reduce((sum, [, charged]) => sum + charged, 0);
  const fees = rows.reduce((sum, [, , fee = 0]) => sum + fee, 0);
  let balance = principal;
  const down = downPayment
    ? [
        {
          period: 1,
          fromDate: monthAfter(0),
          dueDate: monthAfter(0),
          daysInPeriod: 0,
          principalOriginalDue: downPayment,
          principalDue: downPayment,
          principalOutstanding: downPayment,
          principalLoanBalanceOutstanding: (balance -= downPayment),
          interestOriginalDue: 0,
          interestDue: 0,
          interestOutstanding: 0,
          feeChargesDue: 0,
          feeChargesOutstanding: 0,
          penaltyChargesDue: 0,
          penaltyChargesOutstanding: 0,
          totalOriginalDueForPeriod: downPayment,
          totalDueForPeriod: downPayment,
          totalOutstandingForPeriod: downPayment,
          totalActualCostOfLoanForPeriod: 0,
          totalInstallmentAmountForPeriod: downPayment,
          downPaymentPeriod: true,
        },
      ]
    : [];
  return {
    currency,
    loanTermInDays: rows.length * 30,
    totalPrincipalDisbursed: principal,
    totalPrincipalExpected: principal,
    totalPrincipalPaid: 0,
    totalInterestCharged: interest,
    totalFeeChargesCharged: fees,
    totalPenaltyChargesCharged: 0,
    totalRepaymentExpected: principal + interest + fees,
    totalOutstanding: 0,
    totalCredits: 0,
    periods: [
      {
        dueDate: monthAfter(0),
        principalDisbursed: principal,
        principalLoanBalanceOutstanding: principal,
        feeChargesDue: 0,
        feeChargesOutstanding: 0,
        totalOriginalDueForPeriod: 0,
        totalDueForPeriod: 0,
        totalOutstandingForPeriod: 0,
        totalActualCostOfLoanForPeriod: 0,
        downPaymentPeriod: false,
      },
      ...down,
      ...rows.map(([paid, charged, fee = 0], index) => {
        balance -= paid;
        const total = paid + charged + fee;
        return {
          period: index + 1 + down.length,
          fromDate: monthAfter(index),
          dueDate: monthAfter(index + 1),
          daysInPeriod: 30,
          principalOriginalDue: paid,
          principalDue: paid,
          principalOutstanding: paid,
          principalLoanBalanceOutstanding: balance,
          interestOriginalDue: charged,
          interestDue: charged,
          interestOutstanding: charged,
          feeChargesDue: fee,
          feeChargesOutstanding: fee,
          penaltyChargesDue: 0,
          penaltyChargesOutstanding: 0,
          totalOriginalDueForPeriod: total,
          totalDueForPeriod: total,
          totalOutstandingForPeriod: total,
          totalActualCostOfLoanForPeriod: charged + fee,
          totalInstallmentAmountForPeriod: total,
          downPaymentPeriod: false,
        };
      }),
    ],
  };
}
