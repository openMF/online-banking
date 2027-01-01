import {
  trackRequest,
  transientStatus,
  withRetry,
  type RetryEnv,
  type RetryPolicy,
} from "../network";
import { getSelfServiceConfig } from "../self-service";
import {
  buildSelfServiceUrl,
  SelfServiceConfigError,
  type SelfServiceConfig,
} from "../self-service-config";
import { positiveId, record, validDate } from "../savings/client";
import { parseAmount, todayIso, type AmountProblem } from "../transfers";

/**
 * The public loan simulator (US-E05-03): the loan products anyone may simulate and the schedule of
 * one of them, from `/v1/self/loans/simulate`. Nobody signs in: only the tenant is sent, never a
 * credential, a cookie or a client.
 */

export type SimulationFailure =
  /** The site is not set up for an institution. */
  | "notConfigured"
  | "offline"
  /** The service could not be reached, did not answer in time, or failed. */
  | "unavailable"
  /** The institution refused the values (400): {@link SimulationError.field} says which one. */
  | "invalid"
  /** The product is no longer offered (404). */
  | "missing"
  /** An answer that could not be verified. */
  | "malformed"
  /** The caller cancelled the request. */
  | "cancelled";

/** The fields of the simulator a visitor fills in. */
export type SimulationField = "principal" | "repayments";

export class SimulationError extends Error {
  constructor(
    public readonly code: SimulationFailure,
    public readonly field?: SimulationField,
  ) {
    // Never the text of the server.
    super(code);
    this.name = "SimulationError";
  }
}

/** Fineract's PeriodFrequencyType, for repayments. */
export type Period = "day" | "week" | "month" | "year";
/** A rate can also be for the whole term. */
export type RatePeriod = Period | "term";

export interface Limits {
  /** The product's own value: the form starts with it. */
  default: number;
  /** No limit when undefined. */
  min?: number;
  max?: number;
}

export interface SimulationProduct {
  id: number;
  name: string;
  currency: { code: string; decimalPlaces: number };
  principal: Limits;
  repayments: Limits;
  rate: {
    perPeriod: number;
    per: RatePeriod;
    /** The yearly equivalent, when the institution sends it. */
    annual?: number;
    /** Interest on the declining balance, or flat on the original amount. */
    method: "declining" | "flat";
  };
  /** One payment every `every` `frequency`. */
  every: number;
  frequency: Period;
  /** Sent back untouched, so the schedule follows the product's own rules. */
  terms: {
    repaymentFrequencyType: number;
    interestRateFrequencyType: number;
    amortizationType: number;
    interestType: number;
    interestCalculationPeriodType: number;
    transactionProcessingStrategyCode: string;
  };
}

export interface Installment {
  /** Fineract's period number, the down payment included. */
  number: number;
  /**
   * A down payment the product asks for: due on the disbursement day, before the regular payments.
   * The product data does not say it; only the schedule does.
   */
  downPayment: boolean;
  /** `yyyy-MM-dd` */
  from: string;
  /** `yyyy-MM-dd` */
  due: string;
  principal: number;
  interest: number;
  fees: number;
  penalties: number;
  /** What this payment is. */
  total: number;
  /** The principal still owed after it. */
  balance: number;
}

export interface Simulation {
  currency: { code: string; decimalPlaces: number };
  termInDays: number;
  disbursement: { date: string; amount: number };
  totals: {
    principal: number;
    interest: number;
    fees: number;
    penalties: number;
    repayment: number;
  };
  installments: Installment[];
}

const repaymentPeriods: Record<number, Period> = { 0: "day", 1: "week", 2: "month", 3: "year" };
const ratePeriods: Record<number, RatePeriod> = { ...repaymentPeriods, 4: "term" };
const interestMethods: Record<number, SimulationProduct["rate"]["method"]> = {
  0: "declining",
  1: "flat",
};
// Equal principal or equal payments; interest daily or per repayment period.
const amortizations: Record<number, string> = { 0: "equalPrincipal", 1: "equalInstallments" };
const calculationPeriods: Record<number, string> = { 0: "daily", 1: "sameAsRepayment" };

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const positiveAmount = (value: unknown): value is number => finite(value) && value > 0;
/** The entry of `table` for an integer id, or undefined: never one for `"2"` or `2.5`. */
function known<T>(table: Record<number, T>, value: unknown): T | undefined {
  return Number.isInteger(value) && Object.prototype.hasOwnProperty.call(table, value as number)
    ? table[value as number]
    : undefined;
}
const currencyPlaces = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 20;

/** A value and its limits, or undefined when they cannot both hold (minimum above maximum…). */
function limits(
  value: unknown,
  min: unknown,
  max: unknown,
  valid: (candidate: unknown) => candidate is number,
): Limits | undefined {
  if (!valid(value) || (min != null && !valid(min)) || (max != null && !valid(max)))
    return undefined;
  const result: Limits = { default: value };
  if (min != null) result.min = min as number;
  if (max != null) result.max = max as number;
  if ((result.min ?? value) > value || value > (result.max ?? value)) return undefined;
  return result;
}

/** One SelfPublicLoanProductData, or undefined when the simulator cannot use it. */
function parseProduct(data: unknown): SimulationProduct | undefined {
  if (!record(data) || !positiveId(data.id) || !text(data.name)) return undefined;
  // Tranches need dates and amounts a visitor cannot give.
  if (data.multiDisburseLoan === true) return undefined;
  const code = data.currencyCode;
  if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code) || !currencyPlaces(data.currencyDigits))
    return undefined;
  const principal = limits(data.principal, data.minPrincipal, data.maxPrincipal, positiveAmount);
  const repayments = limits(
    data.numberOfRepayments,
    data.minNumberOfRepayments,
    data.maxNumberOfRepayments,
    positiveId,
  );
  const frequency = known(repaymentPeriods, data.repaymentFrequencyType);
  const per = known(ratePeriods, data.interestRatePerPeriodFrequencyType);
  const method = known(interestMethods, data.interestType);
  const rate = data.interestRatePerPeriod;
  const annual = data.annualInterestRate;
  if (
    !principal ||
    !repayments ||
    !frequency ||
    !per ||
    !method ||
    !positiveId(data.repaymentEvery) ||
    !finite(rate) ||
    rate < 0 ||
    (annual != null && (!finite(annual) || annual < 0)) ||
    !known(amortizations, data.amortizationType) ||
    !known(calculationPeriods, data.interestCalculationPeriodType) ||
    !text(data.transactionProcessingStrategyCode)
  )
    return undefined;
  return {
    id: data.id,
    name: data.name.trim(),
    currency: { code, decimalPlaces: data.currencyDigits as number },
    principal,
    repayments,
    rate: { perPeriod: rate, per, ...(annual != null && { annual: annual as number }), method },
    every: data.repaymentEvery,
    frequency,
    terms: {
      repaymentFrequencyType: data.repaymentFrequencyType as number,
      interestRateFrequencyType: data.interestRatePerPeriodFrequencyType as number,
      amortizationType: data.amortizationType as number,
      interestType: data.interestType as number,
      interestCalculationPeriodType: data.interestCalculationPeriodType as number,
      transactionProcessingStrategyCode: data.transactionProcessingStrategyCode,
    },
  };
}

const byName = new Intl.Collator("es", { sensitivity: "base", numeric: true });

/**
 * Adapter for `GET /self/loans/simulate/products`. A product the simulator cannot use is left out
 * instead of hiding all the others; only an answer that is not a list is refused.
 */
export function parseSimulationProducts(data: unknown): SimulationProduct[] {
  if (!Array.isArray(data)) throw new SimulationError("malformed");
  const products: SimulationProduct[] = [];
  for (const item of data) {
    const product = parseProduct(item);
    if (product && !products.some((other) => other.id === product.id)) products.push(product);
  }
  return products.sort((a, b) => byName.compare(a.name, b.name));
}

export type InputProblem =
  | { field: "principal"; kind: AmountProblem | "min" | "max" }
  | { field: "repayments"; kind: "empty" | "format" | "zero" | "min" | "max" };
export type CheckedInput =
  { ok: true; principal: number; repayments: number } | { ok: false; problem: InputProblem };

/** Checks what a visitor typed against the product, in the order of the form. */
export function checkSimulationInput(
  product: SimulationProduct,
  input: { principal: string; repayments: string },
): CheckedInput {
  const fail = (problem: InputProblem): CheckedInput => ({ ok: false, problem });
  const amount = parseAmount(input.principal, product.currency.decimalPlaces);
  if (!amount.ok) return fail({ field: "principal", kind: amount.problem });
  const principal = Number(amount.value);
  if (product.principal.min !== undefined && principal < product.principal.min)
    return fail({ field: "principal", kind: "min" });
  if (product.principal.max !== undefined && principal > product.principal.max)
    return fail({ field: "principal", kind: "max" });
  const typed = input.repayments.trim();
  if (!typed) return fail({ field: "repayments", kind: "empty" });
  if (!/^\d{1,6}$/.test(typed)) return fail({ field: "repayments", kind: "format" });
  const repayments = Number(typed);
  if (repayments === 0) return fail({ field: "repayments", kind: "zero" });
  if (product.repayments.min !== undefined && repayments < product.repayments.min)
    return fail({ field: "repayments", kind: "min" });
  if (product.repayments.max !== undefined && repayments > product.repayments.max)
    return fail({ field: "repayments", kind: "max" });
  return { ok: true, principal, repayments };
}

/**
 * The body of `POST /self/loans/simulate?command=calculateLoanSchedule`: the product's own terms
 * and rate, with the two values of the visitor, as if the loan were disbursed `today`. Never a
 * client: the plugin refuses one.
 */
export function simulationRequest(
  product: SimulationProduct,
  principal: number,
  repayments: number,
  today: string,
) {
  const { terms } = product;
  return {
    productId: product.id,
    principal,
    loanTermFrequency: repayments * product.every,
    loanTermFrequencyType: terms.repaymentFrequencyType,
    numberOfRepayments: repayments,
    repaymentEvery: product.every,
    repaymentFrequencyType: terms.repaymentFrequencyType,
    interestRatePerPeriod: product.rate.perPeriod,
    interestRateFrequencyType: terms.interestRateFrequencyType,
    amortizationType: terms.amortizationType,
    interestType: terms.interestType,
    interestCalculationPeriodType: terms.interestCalculationPeriodType,
    transactionProcessingStrategyCode: terms.transactionProcessingStrategyCode,
    expectedDisbursementDate: today,
    submittedOnDate: today,
    dateFormat: "yyyy-MM-dd",
    locale: "en",
    loanType: "individual",
  };
}

const malformed = (): never => {
  throw new SimulationError("malformed");
};
/** An amount that cannot be negative. Fineract may send a zero as null, unless it is `required`. */
function owed(value: unknown, required = false): number {
  if (value == null) return required ? malformed() : 0;
  return finite(value) && value >= 0 ? value : malformed();
}
/** A Fineract `[y, m, d]` date as `yyyy-MM-dd`. */
function day(value: unknown): string {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isInteger))
    return malformed();
  const [year, month, date] = value as number[];
  const result = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
  return validDate(result) ? result : malformed();
}

/**
 * Adapter for the schedule `calculateLoanSchedule` answers for `product`, and for the `requested`
 * amount and number of payments when given. Refuses it on any doubt.
 */
export function parseSimulation(
  data: unknown,
  product: SimulationProduct,
  requested?: { principal: number; repayments: number },
): Simulation {
  if (!record(data)) return malformed();
  const currency = data.currency;
  if (
    !record(currency) ||
    currency.code !== product.currency.code ||
    !currencyPlaces(currency.decimalPlaces)
  )
    return malformed();
  // Two amounts are the same when they differ by less than half the currency's smallest unit:
  // Fineract rounds each one, and a sum of decimals is not exact in binary.
  const differ = (a: number, b: number) =>
    Math.abs(a - b) >= 0.5 * 10 ** -(currency.decimalPlaces as number);
  if (!positiveId(data.loanTermInDays)) return malformed();
  const periods = data.periods;
  if (!Array.isArray(periods) || periods.length < 2) return malformed();
  const [first, ...rows] = periods as unknown[];
  // The disbursement comes first, and has no number.
  if (!record(first) || first.period != null) return malformed();
  const disbursement = { date: day(first.dueDate), amount: owed(first.principalDisbursed, true) };
  if (disbursement.amount <= 0) return malformed();
  let previous = disbursement.date;
  let owing = disbursement.amount;
  const installments = rows.map((row, index): Installment => {
    if (!record(row) || row.period !== index + 1) return malformed();
    if (row.downPaymentPeriod != null && typeof row.downPaymentPeriod !== "boolean")
      return malformed();
    const installment: Installment = {
      number: index + 1,
      downPayment: row.downPaymentPeriod === true,
      from: day(row.fromDate),
      due: day(row.dueDate),
      principal: owed(row.principalDue),
      interest: owed(row.interestDue),
      fees: owed(row.feeChargesDue),
      penalties: owed(row.penaltyChargesDue),
      total: owed(row.totalDueForPeriod, true),
      // Fineract always sends it, a zero as 0: a missing one is not read as nothing left to pay.
      balance: owed(row.principalLoanBalanceOutstanding, true),
    };
    // Payments come in order, each after the period it closes.
    if (installment.due < previous || installment.from > installment.due) return malformed();
    // A payment is its parts, and what is still owed goes down by its principal.
    const { principal, interest, fees, penalties, total, balance } = installment;
    if (differ(principal + interest + fees + penalties, total)) return malformed();
    if (differ(owing - principal, balance)) return malformed();
    previous = installment.due;
    owing = balance;
    return installment;
  });
  // The payments repay the whole loan.
  if (differ(owing, 0)) return malformed();
  // A down payment comes with regular payments, never alone.
  const regular = installments.filter((installment) => !installment.downPayment);
  if (regular.length === 0) return malformed();
  // The schedule of what was asked for, not of another amount or number of payments.
  if (
    requested &&
    (differ(disbursement.amount, requested.principal) || regular.length !== requested.repayments)
  )
    return malformed();
  const totals = {
    principal: owed(data.totalPrincipalExpected, true),
    interest: owed(data.totalInterestCharged, true),
    fees: owed(data.totalFeeChargesCharged),
    penalties: owed(data.totalPenaltyChargesCharged),
    repayment: owed(data.totalRepaymentExpected, true),
  };
  // The summary is the sum of the payments it sums up.
  const summed = installments.reduce(
    (sum, { principal, interest, fees, penalties, total }) => ({
      principal: sum.principal + principal,
      interest: sum.interest + interest,
      fees: sum.fees + fees,
      penalties: sum.penalties + penalties,
      repayment: sum.repayment + total,
    }),
    { principal: 0, interest: 0, fees: 0, penalties: 0, repayment: 0 },
  );
  const parts = Object.keys(totals) as (keyof typeof totals)[];
  if (parts.some((part) => differ(totals[part], summed[part]))) return malformed();
  return {
    currency: { code: product.currency.code, decimalPlaces: currency.decimalPlaces as number },
    termInDays: data.loanTermInDays,
    disbursement,
    totals,
    installments,
  };
}

/** The field a 400 of the plugin names, the first one in the order of the form. */
function rejectedField(data: unknown): SimulationField | undefined {
  const names =
    record(data) && Array.isArray(data.errors)
      ? data.errors.map((error) => (record(error) ? error.parameterName : undefined))
      : [];
  if (names.includes("principal")) return "principal";
  if (names.includes("numberOfRepayments") || names.includes("loanTermFrequency"))
    return "repayments";
  return undefined;
}

export function createLoanSimulationClient({
  configuration = getSelfServiceConfig,
  transport = fetch,
  timeoutMs = 15_000,
  today = () => todayIso(),
  retry,
}: {
  configuration?: () => Promise<SelfServiceConfig>;
  transport?: typeof fetch;
  timeoutMs?: number;
  /** The visitor's day, as `yyyy-MM-dd`: the simulated loan is disbursed on it. */
  today?: () => string;
  /** Test seam: the retry policy and what it waits with. */
  retry?: { policy?: Partial<RetryPolicy>; env?: Partial<RetryEnv> };
} = {}) {
  type Answer = { status: number; ok: boolean; data: unknown; retryAfter: string | null };

  /** One try, with the tenant and nothing else that could identify anyone. */
  async function attempt(
    config: SelfServiceConfig,
    resource: string,
    query: Record<string, string>,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Answer> {
    const controller = new AbortController();
    let timedOut = false;
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);
    try {
      if (controller.signal.aborted) throw new SimulationError("cancelled");
      const url = buildSelfServiceUrl(config, resource);
      for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
      const response = await transport(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          "Fineract-Platform-TenantId": config.tenantId,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (controller.signal.aborted) throw new SimulationError("cancelled");
      return {
        status: response.status,
        ok: response.ok,
        data,
        retryAfter: response.headers?.get("Retry-After") ?? null,
      };
    } catch (error) {
      if (error instanceof SelfServiceConfigError) throw error;
      if (controller.signal.aborted)
        throw new SimulationError(timedOut ? "unavailable" : "cancelled");
      if (error instanceof SimulationError) throw error;
      throw new SimulationError(
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "unavailable",
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * The request, counted as in flight for the indicator of the app. Both requests only read: the
   * calculation saves nothing, so repeating it after a lost connection or a 503 is safe.
   */
  async function send(
    resource: string,
    query: Record<string, string>,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Answer> {
    let config: SelfServiceConfig;
    try {
      config = await configuration();
    } catch (error) {
      throw new SimulationError(
        error instanceof SelfServiceConfigError && error.transient
          ? "unavailable"
          : "notConfigured",
      );
    }
    return trackRequest((handle) =>
      withRetry(() => attempt(config, resource, query, body, signal), {
        idempotent: true,
        // Offline is not worth another try: the retry gives up at once without a connection.
        transientError: (error) => error instanceof SimulationError && error.code === "unavailable",
        transientResult: (result) => transientStatus(result.status, result.retryAfter),
        signal,
        policy: retry?.policy,
        env: retry?.env,
        onRetry: () => handle.retrying(),
      }).catch((error: unknown) => {
        if (error instanceof SimulationError) throw error;
        if (error instanceof SelfServiceConfigError) {
          throw new SimulationError(error.transient ? "unavailable" : "notConfigured");
        }
        // A wait between tries that was cancelled ends with the reason of the signal.
        throw new SimulationError(signal?.aborted ? "cancelled" : "unavailable");
      }),
    );
  }

  return {
    /** The products anyone may simulate, sorted by name. */
    async products(signal?: AbortSignal): Promise<SimulationProduct[]> {
      const answer = await send("loans/simulate/products", {}, undefined, signal);
      if (!answer.ok) throw new SimulationError("unavailable");
      return parseSimulationProducts(answer.data);
    },

    /** The schedule of `product` for the values the visitor chose. */
    async calculate(
      product: SimulationProduct,
      input: { principal: number; repayments: number },
      signal?: AbortSignal,
    ): Promise<Simulation> {
      if (!positiveAmount(input.principal)) throw new SimulationError("invalid", "principal");
      if (!positiveId(input.repayments)) throw new SimulationError("invalid", "repayments");
      const answer = await send(
        "loans/simulate",
        { command: "calculateLoanSchedule" },
        simulationRequest(product, input.principal, input.repayments, today()),
        signal,
      );
      if (answer.status === 400 || answer.status === 422)
        throw new SimulationError("invalid", rejectedField(answer.data));
      if (answer.status === 404) throw new SimulationError("missing");
      if (!answer.ok) throw new SimulationError("unavailable");
      return parseSimulation(answer.data, product, input);
    },
  };
}

export type LoanSimulationClient = ReturnType<typeof createLoanSimulationClient>;
