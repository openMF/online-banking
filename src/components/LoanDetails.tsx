import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { translateWith, useI18n } from "../i18n";
import { AccountsError } from "../lib/accounts/client";
import { formatDay, money } from "../lib/accounts/format";
import type { LoanDetails as Details, LoanDetailsClient } from "../lib/accounts/loanDetails";
import type { LoanSummary } from "../lib/accounts/loans";
import { loanStatusLabels } from "../lib/accounts/messages";
import type { LoanChargesClient } from "../lib/loans/charges";
import type { GuarantorClient } from "../lib/loans/guarantors";
import { frequencyText, rateText } from "../lib/loans/terms";
import { formatAmount } from "../lib/transfers";
import { LoanCharges } from "./LoanCharges";
import { LoanGuarantors } from "./LoanGuarantors";

const messages: Record<AccountsError["code"], string> = {
  expired: "Tu sesión ha expirado. Inicia sesión de nuevo.",
  denied: "Tu institución no autorizó esta consulta. No se muestran datos protegidos.",
  unavailable: "No pudimos consultar este préstamo. Intenta la consulta de nuevo.",
  offline: "Sin conexión a internet. Revisa tu conexión e inténtalo de nuevo.",
  malformed: "No pudimos verificar la respuesta de tu institución.",
};
const stateLabels: Record<Details["schedule"][number]["state"], string> = {
  paid: "Pagado",
  overdue: "Vencido",
  due: "Pendiente",
};
// The label of each transaction type the customer is shown; another one keeps the server's word.
const transactionLabels: Record<number, string> = {
  1: "Desembolso",
  2: "Pago",
  4: "Condonación de interés",
  5: "Pago al desembolso",
  6: "Castigado",
  8: "Pago de recuperación",
  9: "Condonación de cargos",
  16: "Reembolso",
  17: "Pago de cargo",
  18: "Reembolso",
  20: "Devolución de saldo a favor",
  23: "Crédito de cortesía",
  24: "Reembolso de cargo",
  25: "Contracargo",
  27: "Cancelación contable",
  28: "Enganche",
  31: "Condonación de interés",
  33: "Reembolso de interés",
};
const dateLabels: [keyof Details["dates"], string][] = [
  ["submitted", "Fecha de solicitud"],
  ["approved", "Fecha de aprobación"],
  ["disbursed", "Fecha de desembolso"],
  ["maturity", "Fecha de vencimiento"],
  ["closed", "Fecha de cierre"],
];

/** One loan of the signed-in customer: its summary, schedule and transactions (US-E05-02). */
export function LoanDetails({
  client,
  charges,
  guarantors,
  loan,
  onExpired,
  onClose,
}: {
  client: LoanDetailsClient;
  charges: LoanChargesClient;
  guarantors: GuarantorClient;
  /** The row the customer opened. It names the loan until the details arrive. */
  loan: LoanSummary;
  onExpired: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [details, setDetails] = useState<Details>();
  const [error, setError] = useState<AccountsError>();
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const expiredRef = useRef(onExpired);
  expiredRef.current = onExpired;
  const loading = !details && !error;
  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    setError(undefined);
    const controller = new AbortController();
    void client.details(loan.id, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setDetails(next);
      },
      (failure) => {
        if (controller.signal.aborted) return;
        const known = failure instanceof AccountsError ? failure : new AccountsError("unavailable");
        if (known.code === "expired") expiredRef.current();
        else setError(known);
      },
    );
    return () => controller.abort();
  }, [client, loan.id, attempt]);

  const shown = details ?? loan;
  const currency = shown.currency;
  const amount = (value: number) => money(value, currency);
  // Without the currency code: the caption of the table says it once.
  const plain = (value: number) =>
    formatAmount(value.toFixed(currency.decimalPlaces), currency.decimalPlaces);
  const day = (value: string) => <time dateTime={value}>{formatDay(value, locale)}</time>;
  const pair = (label: string, value: ReactNode) => (
    <Fragment key={label}>
      <dt>{t(label)}</dt>
      <dd>{value}</dd>
    </Fragment>
  );

  function summary(current: Details) {
    const { summary: totals, nextPayment, rate, repayments } = current;
    return (
      <dl className="loan-details">
        {pair(totals ? "Monto del préstamo" : "Monto solicitado", amount(current.principal))}
        {totals && (
          <>
            {pair("Monto desembolsado", amount(totals.disbursed))}
            {pair("Saldo pendiente", amount(totals.totalOutstanding))}
            {pair("Total pagado", amount(totals.totalPaid))}
            {totals.totalOverdue > 0 && pair("Monto vencido", amount(totals.totalOverdue))}
            {pair("Interés pendiente", amount(totals.interestOutstanding))}
            {totals.feesOutstanding > 0 &&
              pair("Cargos pendientes", amount(totals.feesOutstanding))}
          </>
        )}
        {nextPayment &&
          pair(
            "Próximo pago",
            <>
              {day(nextPayment.date)}
              {nextPayment.amount !== undefined && ` · ${amount(nextPayment.amount)}`}
            </>,
          )}
        {rate && pair("Tasa", rateText(rate, locale))}
        {repayments && (
          <>
            {pair("Número de pagos", repayments.count)}
            {pair("Frecuencia de pago", frequencyText(repayments.every, repayments.frequency))}
          </>
        )}
      </dl>
    );
  }

  function schedule(current: Details) {
    if (current.schedule.length === 0)
      return (
        <p className="savings-accounts-empty">
          {t("Este préstamo aún no tiene calendario de pagos.")}
        </p>
      );
    const withFees = current.schedule.some((period) => period.fees > 0);
    // Regular payments are numbered from 1, after a down payment.
    let number = 0;
    return (
      <div
        className="loan-schedule-scroll"
        role="region"
        aria-labelledby="loan-schedule-caption"
        tabIndex={0}
      >
        <table className="loan-schedule">
          <caption id="loan-schedule-caption">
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
              <th scope="col">{t("Estado")}</th>
            </tr>
          </thead>
          <tbody>
            {current.schedule.map((period) => (
              <tr key={period.number} className={`loan-period-${period.state}`}>
                <th scope="row">{period.downPayment ? t("Enganche") : (number += 1)}</th>
                <td>{day(period.due)}</td>
                <td>{plain(period.principal)}</td>
                <td>{plain(period.interest)}</td>
                {withFees && <td>{plain(period.fees)}</td>}
                <td>{plain(period.total)}</td>
                <td>{plain(period.balance)}</td>
                <td>{t(stateLabels[period.state])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function transactions(current: Details) {
    if (current.transactions.length === 0)
      return <p className="savings-accounts-empty">{t("No hay movimientos para mostrar.")}</p>;
    return (
      <ol className="account-list">
        {current.transactions.map((transaction) => (
          <li
            className="account-item"
            key={transaction.id}
            data-testid={`loan-transaction-${transaction.id}`}
          >
            <div className="account-item-heading">
              <strong>
                {transactionLabels[transaction.type.id]
                  ? t(transactionLabels[transaction.type.id])
                  : transaction.type.value}
              </strong>
              <span className="loan-transaction-amount">{amount(transaction.amount)}</span>
            </div>
            <p className="account-item-meta">
              {day(transaction.date)}
              {" · "}
              {translateWith("Saldo {amount}", { amount: amount(transaction.balance) })}
            </p>
            {/* How a payment was split; a disbursement has only principal. */}
            {transaction.interest + transaction.fees > 0 && (
              <p className="account-item-meta">
                {translateWith("Capital {principal} · Interés {interest} · Cargos {fees}", {
                  principal: amount(transaction.principal),
                  interest: amount(transaction.interest),
                  fees: amount(transaction.fees),
                })}
              </p>
            )}
          </li>
        ))}
      </ol>
    );
  }

  const dates = details
    ? dateLabels.flatMap(([key, label]) => {
        const value = details.dates[key];
        return value ? [[label, value] as const] : [];
      })
    : [];
  return (
    <section
      className="savings-details loan-details-screen"
      aria-labelledby="loan-details-heading"
      aria-busy={loading}
      data-testid="loan-details"
    >
      <div className="account-item-heading">
        <h2 id="loan-details-heading" ref={heading} tabIndex={-1}>
          {shown.productName ?? t("Préstamo")}
        </h2>
        <span className="loan-item-badges">
          {shown.inArrears && (
            <span className="account-status account-status-alert">{t("En atraso")}</span>
          )}
          <span className="account-status">
            {loanStatusLabels[shown.status.id]
              ? t(loanStatusLabels[shown.status.id])
              : shown.status.value}
          </span>
        </span>
      </div>
      <p className="account-item-meta">
        {translateWith("Préstamo {number}", { number: shown.accountNo })}
      </p>
      <p className="savings-accounts-status" role="status">
        {loading ? t("Consultando tu préstamo…") : ""}
      </p>
      {error && (
        <div className="savings-accounts-error">
          <p className="form-error" role="alert">
            {t(messages[error.code])}
          </p>
          {error.code !== "denied" && (
            <button
              type="button"
              className="button button-outline button-small"
              onClick={() => setAttempt((current) => current + 1)}
            >
              {t("Reintentar")}
            </button>
          )}
        </div>
      )}
      {details && (
        <>
          {summary(details)}
          {dates.length > 0 && (
            <>
              <h3>{t("Fechas")}</h3>
              <dl className="loan-details">
                {dates.map(([label, value]) => pair(label, day(value)))}
              </dl>
            </>
          )}
          <h3>{t("Calendario de pagos")}</h3>
          {schedule(details)}
          <h3>{t("Movimientos")}</h3>
          {transactions(details)}
          <LoanCharges client={charges} loanId={loan.id} onExpired={onExpired} />
          <LoanGuarantors client={guarantors} loanId={loan.id} onExpired={onExpired} />
        </>
      )}
      <div className="loan-actions">
        <button type="button" className="button button-outline" onClick={onClose}>
          {t("Volver a mi sesión")}
        </button>
      </div>
    </section>
  );
}
