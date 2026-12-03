import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { translate, translateWith, useI18n } from "../i18n";
import { formatDay, money } from "../lib/accounts/format";
import {
  checkSimulationInput,
  SimulationError,
  type Installment,
  type InputProblem,
  type Limits,
  type LoanSimulationClient,
  type Period,
  type RatePeriod,
  type Simulation,
  type SimulationFailure,
  type SimulationField,
  type SimulationProduct,
} from "../lib/loans/simulation";
import { formatAmount } from "../lib/transfers";
import { Brand } from "./ui";

const offline = "Sin conexión a internet. Revisa tu conexión e inténtalo de nuevo.";
const malformed = "No pudimos verificar la respuesta de tu institución.";
const notConfigured = "El simulador no está disponible en este sitio.";
const refused = "El banco no aceptó estos datos. Revisa el monto y el número de pagos.";
const listUnavailable = "No pudimos consultar los créditos. Intenta de nuevo.";
const calculationUnavailable = "No pudimos calcular la simulación. Intenta de nuevo.";
const listMessages: Record<SimulationFailure, string> = {
  notConfigured,
  offline,
  unavailable: listUnavailable,
  invalid: listUnavailable,
  missing: listUnavailable,
  malformed,
  cancelled: listUnavailable,
};
const calculationMessages: Record<SimulationFailure, string> = {
  notConfigured,
  offline,
  unavailable: calculationUnavailable,
  invalid: refused,
  // The list is read again, but it may fail: nothing is said about it here.
  missing: "Este crédito ya no está disponible.",
  malformed,
  cancelled: calculationUnavailable,
};
// How often the payments come: every period, or every few. The placeholder names match the keys
// the savings charges already use.
const frequencies: Record<Period, { one: string; many: string; name: string }> = {
  day: { one: "Diaria", many: "Cada {days} días", name: "days" },
  week: { one: "Semanal", many: "Cada {weeks} semanas", name: "weeks" },
  month: { one: "Mensual", many: "Cada {months} meses", name: "months" },
  year: { one: "Anual", many: "Cada {years} años", name: "years" },
};
const rates: Record<RatePeriod, string> = {
  day: "{rate}% diario",
  week: "{rate}% semanal",
  month: "{rate}% mensual",
  year: "{rate}% anual",
  term: "{rate}% por todo el plazo",
};

type Problem =
  | InputProblem
  | { field: "product"; kind: "empty" }
  /** The institution refused the value. */
  | { field: SimulationField; kind: "refused" };

/** The minimum equals the maximum: there is nothing to choose. */
const fixed = (limits: Limits) => limits.min !== undefined && limits.min === limits.max;
/** An amount in the currency's own decimals, without its code: the table says it once. */
const plain = (value: number, currency: Simulation["currency"]) =>
  formatAmount(value.toFixed(currency.decimalPlaces), currency.decimalPlaces);

function frequencyOf(product: SimulationProduct) {
  const { one, many, name } = frequencies[product.frequency];
  return product.every === 1 ? translate(one) : translateWith(many, { [name]: product.every });
}
function limitsOf(limits: Limits, show: (value: number) => string | number) {
  const { min, max } = limits;
  if (min !== undefined && max !== undefined)
    return translateWith("Mínimo {min}, máximo {max}", { min: show(min), max: show(max) });
  if (min !== undefined) return translateWith("Mínimo {min}", { min: show(min) });
  if (max !== undefined) return translateWith("Máximo {max}", { max: show(max) });
  return undefined;
}
/** "1,010 MXN", "1,010 MXN; el último, 1,015 MXN", or the first and the last when they all vary. */
function paymentOf(installments: Installment[], currency: Simulation["currency"]) {
  const totals = installments.map((installment) => installment.total);
  const [first] = totals;
  const last = totals[totals.length - 1];
  const show = (value: number) => money(value, currency);
  if (totals.every((total) => total === first)) return show(first);
  if (totals.slice(0, -1).every((total) => total === first))
    return translateWith("{amount}; el último, {last}", { amount: show(first), last: show(last) });
  return translateWith("Primer pago {first}, último pago {last}", {
    first: show(first),
    last: show(last),
  });
}

/**
 * The public loan simulator (US-E05-03): anyone picks one of the institution's loans, an amount and
 * a number of payments, and sees the schedule. Nothing is saved; applying needs a sign-in.
 */
export function LoanSimulator({
  client,
  onSignIn,
}: {
  client: LoanSimulationClient;
  onSignIn: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const ids = {
    product: `${id}-product`,
    principalHint: `${id}-principal-hint`,
    repaymentsHint: `${id}-repayments-hint`,
    error: `${id}-error`,
    result: `${id}-result`,
    caption: `${id}-caption`,
  };
  const [attempt, setAttempt] = useState(0);
  // The latest answer for the list: kept while it is read again, so the form stays in place.
  const [list, setList] = useState<{
    attempt: number;
    products?: SimulationProduct[];
    error?: SimulationError;
  }>();
  const [productId, setProductId] = useState<number>();
  const [principal, setPrincipal] = useState("");
  const [repayments, setRepayments] = useState("");
  const [problem, setProblem] = useState<Problem>();
  const [failure, setFailure] = useState<SimulationError>();
  const [calculating, setCalculating] = useState(false);
  const [result, setResult] = useState<{ product: SimulationProduct; simulation: Simulation }>();
  const pending = useRef<AbortController | null>(null);
  const fields = {
    product: useRef<HTMLSelectElement>(null),
    principal: useRef<HTMLInputElement>(null),
    repayments: useRef<HTMLInputElement>(null),
  };
  const heading = useRef<HTMLHeadingElement>(null);

  /** The loan and its own values, as the form starts. */
  function select(next?: SimulationProduct) {
    setProductId(next?.id);
    setPrincipal(next ? String(next.principal.default) : "");
    setRepayments(next ? String(next.repayments.default) : "");
  }
  /** Any change to the form: a result, a calculation on its way, or a problem no longer applies. */
  function changed() {
    pending.current?.abort();
    pending.current = null;
    setCalculating(false);
    setResult(undefined);
    setProblem(undefined);
    setFailure(undefined);
  }

  useEffect(() => {
    const controller = new AbortController();
    void client.products(controller.signal).then(
      (products) => {
        if (controller.signal.aborted) return;
        setList({ attempt, products });
        // A single loan needs no choosing.
        if (products.length === 1) select(products[0]);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setList({
          attempt,
          error: error instanceof SimulationError ? error : new SimulationError("unavailable"),
        });
      },
    );
    return () => controller.abort();
  }, [client, attempt]);
  // Closing the dialog drops a calculation still on its way.
  useEffect(() => () => pending.current?.abort(), []);
  // Each problem takes the focus to its field, even the same one twice in a row.
  useEffect(() => {
    if (problem) fields[problem.field].current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the refs never change
  }, [problem]);
  useEffect(() => {
    if (result) heading.current?.focus();
  }, [result]);

  const loadingList = list?.attempt !== attempt;
  const products = list?.products;
  const product = products?.find((candidate) => candidate.id === productId);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // While the list is read again, the loan or its limits may be about to change.
    if (loadingList) return;
    if (!product) {
      changed();
      setProblem({ field: "product", kind: "empty" });
      return;
    }
    const checked = checkSimulationInput(product, { principal, repayments });
    changed();
    if (!checked.ok) {
      setProblem(checked.problem);
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setCalculating(true);
    void client.calculate(product, checked, controller.signal).then(
      (simulation) => {
        if (controller.signal.aborted) return;
        pending.current = null;
        setCalculating(false);
        setResult({ product, simulation });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        pending.current = null;
        setCalculating(false);
        const reason =
          error instanceof SimulationError ? error : new SimulationError("unavailable");
        if (reason.code === "missing") {
          // The loan is gone: choose again from the list as it is now.
          select(undefined);
          setFailure(reason);
          setAttempt((value) => value + 1);
          fields.product.current?.focus();
        } else if (reason.code === "invalid" && reason.field) {
          // On its field; a value the loan fixes has no field, and the message is the same.
          setProblem({ field: reason.field, kind: "refused" });
        } else setFailure(reason);
      },
    );
  }

  /** An amount of the chosen loan, with its currency. */
  const show = (value: number) => (product ? money(value, product.currency) : String(value));
  function problemText(current: Problem): string {
    if (current.kind === "refused") return t(refused);
    if (current.field === "product") return t("Elige un crédito.");
    if (current.field === "principal") {
      const places = product?.currency.decimalPlaces ?? 0;
      switch (current.kind) {
        case "empty":
          return t("Escribe el monto.");
        case "format":
          return t("Escribe el importe solo con números y punto decimal, por ejemplo 1250.50.");
        case "zero":
          return t("El importe debe ser mayor que cero.");
        case "decimals":
          return places === 0
            ? t("Esta moneda no admite decimales.")
            : translateWith("Esta moneda admite como máximo {places} decimales.", { places });
        case "min":
          return translateWith("El monto mínimo es {min}.", { min: show(product!.principal.min!) });
        case "max":
          return translateWith("El monto máximo es {max}.", { max: show(product!.principal.max!) });
      }
    }
    switch (current.kind) {
      case "empty":
        return t("Escribe el número de pagos.");
      case "format":
        return t("Escribe solo números, sin decimales.");
      case "zero":
        return t("El número de pagos debe ser mayor que cero.");
      case "min":
        return translateWith("Mínimo {min} pagos.", { min: product!.repayments.min! });
      case "max":
        return translateWith("Máximo {max} pagos.", { max: product!.repayments.max! });
    }
  }
  /** The field's hint, and its problem when it has one. */
  const describedBy = (field: Problem["field"], hint?: string) =>
    [hint, problem?.field === field ? ids.error : undefined].filter(Boolean).join(" ") || undefined;
  const invalid = (field: Problem["field"]) => (problem?.field === field ? true : undefined);
  const number = (value: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value);
  function rateOf(rate: SimulationProduct["rate"]) {
    if (rate.perPeriod === 0) return t("Sin interés");
    const text = translateWith(rates[rate.per], { rate: number(rate.perPeriod) });
    // A rate per day, week or month also reads as a yearly one.
    return rate.per !== "year" && rate.per !== "term" && rate.annual
      ? `${text} ${translateWith("(equivale a {annual}% anual)", { annual: number(rate.annual) })}`
      : text;
  }
  const day = (value: string) => <time dateTime={value}>{formatDay(value, locale)}</time>;

  const terms = (current: SimulationProduct) => (
    <>
      <dt>{t("Tasa")}</dt>
      <dd>{rateOf(current.rate)}</dd>
      {current.rate.perPeriod > 0 && (
        <>
          <dt>{t("Tipo de interés")}</dt>
          <dd>
            {t(
              current.rate.method === "flat"
                ? "Sobre el monto original (tasa plana)"
                : "Sobre saldos insolutos",
            )}
          </dd>
        </>
      )}
      <dt>{t("Frecuencia de pago")}</dt>
      <dd>{frequencyOf(current)}</dd>
    </>
  );

  function form(current: SimulationProduct[]) {
    const principalHint = product && limitsOf(product.principal, show);
    const repaymentsHint = product && limitsOf(product.repayments, (value) => value);
    return (
      <form className="form-stack" onSubmit={submit} noValidate>
        <label>
          {t("Producto de préstamo")}
          <select
            id={ids.product}
            ref={fields.product}
            value={productId ?? ""}
            onChange={(event) => {
              changed();
              select(current.find((candidate) => candidate.id === Number(event.target.value)));
            }}
            aria-invalid={invalid("product")}
            aria-describedby={describedBy("product")}
          >
            {(current.length > 1 || !product) && <option value="">{t("Elige un crédito")}</option>}
            {current.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        </label>
        {product && (
          <>
            <dl className="loan-details loan-simulator-terms">
              {terms(product)}
              {fixed(product.principal) && (
                <>
                  <dt>{t("Monto")}</dt>
                  <dd>
                    {translateWith("Fijo: {value}", { value: show(product.principal.default) })}
                  </dd>
                </>
              )}
              {fixed(product.repayments) && (
                <>
                  <dt>{t("Número de pagos")}</dt>
                  <dd>{translateWith("Fijo: {value}", { value: product.repayments.default })}</dd>
                </>
              )}
            </dl>
            {!fixed(product.principal) && (
              <div className="loan-simulator-field">
                <label>
                  {t("Monto")} ({product.currency.code})
                  <input
                    ref={fields.principal}
                    name="principal"
                    inputMode="decimal"
                    autoComplete="off"
                    value={principal}
                    onChange={(event) => {
                      changed();
                      setPrincipal(event.target.value);
                    }}
                    aria-invalid={invalid("principal")}
                    aria-describedby={describedBy(
                      "principal",
                      principalHint ? ids.principalHint : undefined,
                    )}
                  />
                </label>
                {principalHint && (
                  <p id={ids.principalHint} className="loan-simulator-hint">
                    {principalHint}
                  </p>
                )}
              </div>
            )}
            {!fixed(product.repayments) && (
              <div className="loan-simulator-field">
                <label>
                  {t("Número de pagos")}
                  <input
                    ref={fields.repayments}
                    name="repayments"
                    inputMode="numeric"
                    autoComplete="off"
                    value={repayments}
                    onChange={(event) => {
                      changed();
                      setRepayments(event.target.value);
                    }}
                    aria-invalid={invalid("repayments")}
                    aria-describedby={describedBy(
                      "repayments",
                      repaymentsHint ? ids.repaymentsHint : undefined,
                    )}
                  />
                </label>
                {repaymentsHint && (
                  <p id={ids.repaymentsHint} className="loan-simulator-hint">
                    {repaymentsHint}
                  </p>
                )}
              </div>
            )}
          </>
        )}
        {(problem || failure) && (
          <p id={ids.error} className="form-error" role="alert">
            {problem ? problemText(problem) : t(calculationMessages[failure!.code])}
          </p>
        )}
        <button type="submit" className="button button-primary" disabled={loadingList}>
          {t("Simular")}
        </button>
      </form>
    );
  }

  function outcome({ product: simulated, simulation }: NonNullable<typeof result>) {
    const { currency, totals, installments } = simulation;
    const amount = (value: number) => money(value, currency);
    const charges = totals.fees + totals.penalties;
    const withFees = installments.some(
      (installment) => installment.fees + installment.penalties > 0,
    );
    // A down payment is shown apart: the count, each payment and their dates are the regular ones,
    // numbered from 1 after it.
    const regular = installments.filter((installment) => !installment.downPayment);
    const downPayments = installments.filter((installment) => installment.downPayment);
    const numbers = new Map(regular.map((installment, index) => [installment, index + 1]));
    const last = regular[regular.length - 1];
    return (
      <section className="loan-simulation-result" aria-labelledby={ids.result}>
        <h3 id={ids.result} ref={heading} tabIndex={-1}>
          {t("Tu simulación")}
        </h3>
        <dl className="loan-details">
          <dt>{t("Monto del crédito")}</dt>
          <dd>{amount(simulation.disbursement.amount)}</dd>
          {downPayments.length > 0 && (
            <>
              <dt>{t("Enganche")}</dt>
              <dd>
                {amount(downPayments.reduce((sum, installment) => sum + installment.total, 0))} (
                {day(downPayments[0].due)})
              </dd>
            </>
          )}
          <dt>{t("Cada pago")}</dt>
          <dd>{paymentOf(regular, currency)}</dd>
          <dt>{t("Número de pagos")}</dt>
          <dd>{regular.length}</dd>
          {terms(simulated)}
          <dt>{t("Interés total")}</dt>
          <dd>{amount(totals.interest)}</dd>
          {charges > 0 && (
            <>
              <dt>{t("Cargos")}</dt>
              <dd>{amount(charges)}</dd>
            </>
          )}
          <dt>{t("Total a pagar")}</dt>
          <dd>{amount(totals.repayment)}</dd>
          <dt>{t("Fecha del primer pago")}</dt>
          <dd>{day(regular[0].due)}</dd>
          <dt>{t("Fecha del último pago")}</dt>
          <dd>{day(last.due)}</dd>
        </dl>
        <div
          className="loan-schedule-scroll"
          role="region"
          aria-labelledby={ids.caption}
          tabIndex={0}
        >
          <table className="loan-schedule">
            <caption id={ids.caption}>
              {translateWith("Calendario de pagos ({currency})", { currency: currency.code })}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t("No.")}</th>
                <th scope="col">{t("Fecha")}</th>
                <th scope="col">{t("Capital")}</th>
                <th scope="col">{t("Interés")}</th>
                {withFees && <th scope="col">{t("Cargos")}</th>}
                <th scope="col">{t("Pago")}</th>
                <th scope="col">{t("Saldo")}</th>
              </tr>
            </thead>
            <tbody>
              {installments.map((installment) => (
                <tr key={installment.number}>
                  <th scope="row">
                    {installment.downPayment ? t("Enganche") : numbers.get(installment)}
                  </th>
                  <td>{day(installment.due)}</td>
                  <td>{plain(installment.principal, currency)}</td>
                  <td>{plain(installment.interest, currency)}</td>
                  {withFees && <td>{plain(installment.fees + installment.penalties, currency)}</td>}
                  <td>{plain(installment.total, currency)}</td>
                  <td>{plain(installment.balance, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="loan-simulator-note">
          {translateWith(
            "Simulación con las condiciones actuales del producto, como si el crédito se entregara hoy ({date}). Es informativa: no es una oferta, cotización ni aprobación, y no es un CAT. No incluye seguros, IVA ni comisiones que no aparezcan en el calendario. Tu institución confirma las condiciones finales al revisar tu solicitud.",
            { date: formatDay(simulation.disbursement.date, locale) },
          )}
        </p>
        <button type="button" className="button button-primary" onClick={onSignIn}>
          {t("Inicia sesión para solicitarlo")}
        </button>
      </section>
    );
  }

  return (
    <div
      className="access-content loan-simulator"
      aria-busy={loadingList || calculating}
      data-testid="loan-simulator"
    >
      <Brand compact />
      <div className="modal-heading">
        <h3>{t("Simulador de crédito")}</h3>
        <p>
          {t("Calcula tus pagos con los créditos de tu institución. No necesitas iniciar sesión.")}
        </p>
      </div>
      <p className="savings-accounts-status" role="status">
        {loadingList ? t("Consultando los créditos…") : calculating ? t("Calculando…") : ""}
      </p>
      {!loadingList && list?.error && (
        <div className="savings-accounts-error">
          <p className="form-error" role="alert">
            {t(listMessages[list.error.code])}
          </p>
          {list.error.code !== "notConfigured" && (
            <button
              type="button"
              className="button button-outline button-small"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t("Reintentar")}
            </button>
          )}
        </div>
      )}
      {products &&
        (products.length === 0
          ? !loadingList && (
              <p className="savings-accounts-empty">
                {t("Por ahora no hay créditos para simular.")}
              </p>
            )
          : form(products))}
      {result && outcome(result)}
    </div>
  );
}
