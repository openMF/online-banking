import { useEffect, useRef, useState } from "react";
import { translateWith, useI18n } from "../i18n";
import { AccountsError } from "../lib/accounts/client";
import { formatDay, money } from "../lib/accounts/format";
import {
  activeLoan,
  type ClientLoans,
  type LoanAccountsClient,
  type LoanSummary,
  type NextPayment,
} from "../lib/accounts/loans";
import { loanStatusLabels, loansMessages } from "../lib/accounts/messages";

/** The next payment of a loan: read, none due, or not available. */
type Next = { payment?: NextPayment } | "failed";

/** The loans of every client linked to this login (US-E05-01). Read only. */
export function LoanAccounts({
  client,
  onExpired,
  onOpen,
  focusLoan,
  onFocused,
}: {
  client: LoanAccountsClient;
  onExpired: () => void;
  /** Opens the details of a loan (US-E05-02). */
  onOpen?: (loan: LoanSummary) => void;
  /** The loan the customer comes back from: its row gets the focus once the list is read. */
  focusLoan?: number;
  onFocused?: () => void;
}) {
  const { t, locale } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const opens = useRef(new Map<number, HTMLButtonElement>());
  const [groups, setGroups] = useState<ClientLoans[]>();
  const [error, setError] = useState<AccountsError>();
  const [attempt, setAttempt] = useState(0);
  // The next payments of the list on screen, by loan: read once the list is, cleared with it.
  const [next, setNext] = useState(new Map<number, Next>());
  const expiredRef = useRef(onExpired);
  expiredRef.current = onExpired;
  const loading = !groups && !error;

  useEffect(() => {
    setGroups(undefined);
    setError(undefined);
    setNext(new Map());
    const controller = new AbortController();
    const expired = (failure: unknown) =>
      failure instanceof AccountsError && failure.code === "expired";
    void client.listLoans(controller.signal).then(
      (list) => {
        if (controller.signal.aborted) return;
        setGroups(list);
        const known = (id: number, value: Next) =>
          setNext((current) => new Map(current).set(id, value));
        // Each active loan apart: one that fails leaves the others, and the list, in place.
        for (const loan of list.flatMap((group) => group.loans)) {
          if (!activeLoan.has(loan.status.id)) continue;
          void client.nextPayment(loan.id, controller.signal).then(
            (payment) => {
              if (!controller.signal.aborted) known(loan.id, { payment });
            },
            (failure) => {
              if (controller.signal.aborted) return;
              if (expired(failure)) return expiredRef.current();
              known(loan.id, "failed");
            },
          );
        }
      },
      (failure) => {
        if (controller.signal.aborted) return;
        if (expired(failure)) return expiredRef.current();
        setError(failure instanceof AccountsError ? failure : new AccountsError("unavailable"));
      },
    );
    return () => controller.abort();
  }, [client, attempt]);
  useEffect(() => {
    // Only a list that was read says whether the loan is still there: after a failure, the
    // target waits for "Reintentar".
    if (!groups || focusLoan == null) return;
    // Unless the customer has already moved on while the list was read.
    if (!document.activeElement || document.activeElement === document.body)
      (opens.current.get(focusLoan) ?? heading.current)?.focus();
    onFocused?.();
  }, [groups, focusLoan, onFocused]);

  const status = (loan: LoanSummary) =>
    loanStatusLabels[loan.status.id] ? t(loanStatusLabels[loan.status.id]) : loan.status.value;
  const nextPayment = (loan: LoanSummary) => {
    const known = next.get(loan.id);
    if (!known) return t("Consultando…");
    if (known === "failed") return t("No disponible");
    if (!known.payment) return t("Sin pagos pendientes");
    const { date, amount } = known.payment;
    return (
      <>
        <time dateTime={date}>{formatDay(date, locale)}</time>
        {amount !== undefined && ` · ${money(amount, loan.currency)}`}
      </>
    );
  };
  const row = (loan: LoanSummary) => {
    const application = loan.outstanding === undefined;
    return (
      <li className="account-item" key={loan.id} data-testid={`loan-account-${loan.id}`}>
        <div className="account-item-heading">
          {onOpen ? (
            <button
              type="button"
              className="account-item-open"
              aria-label={translateWith("Ver detalles de {product}, préstamo {number}", {
                product: loan.productName ?? t("Préstamo"),
                number: loan.accountNo,
              })}
              ref={(node) => {
                if (node) opens.current.set(loan.id, node);
                else opens.current.delete(loan.id);
              }}
              onClick={() => onOpen(loan)}
            >
              {loan.productName ?? t("Préstamo")}
            </button>
          ) : (
            <strong>{loan.productName ?? t("Préstamo")}</strong>
          )}
          <span className="loan-item-badges">
            {loan.inArrears && (
              <span className="account-status account-status-alert">{t("En atraso")}</span>
            )}
            <span className="account-status">{status(loan)}</span>
          </span>
        </div>
        <p className="account-item-meta">
          {translateWith("Préstamo {number}", { number: loan.accountNo })}
        </p>
        <dl className="loan-item-amounts">
          <dt>{t(application ? "Monto solicitado" : "Monto del préstamo")}</dt>
          <dd>{money(loan.principal, loan.currency)}</dd>
          {loan.outstanding !== undefined && (
            <>
              <dt>{t("Saldo pendiente")}</dt>
              <dd>{money(loan.outstanding, loan.currency)}</dd>
            </>
          )}
          {activeLoan.has(loan.status.id) && (
            <>
              <dt>{t("Próximo pago")}</dt>
              <dd>{nextPayment(loan)}</dd>
            </>
          )}
        </dl>
      </li>
    );
  };
  const empty = groups?.every((group) => group.loans.length === 0);
  return (
    <section
      className="savings-accounts loan-accounts"
      aria-labelledby="loan-accounts-heading"
      aria-busy={loading}
      data-testid="loan-accounts"
    >
      <h2 id="loan-accounts-heading" ref={heading} tabIndex={-1}>
        {t("Mis préstamos")}
      </h2>
      <p className="savings-accounts-status" role="status">
        {loading ? t("Consultando tus préstamos…") : ""}
      </p>
      {error && (
        <div className="savings-accounts-error">
          <p className="form-error" role="alert">
            {t(loansMessages[error.code])}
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
      {groups &&
        (empty ? (
          <p className="savings-accounts-empty">{t("Aún no tienes préstamos.")}</p>
        ) : groups.length === 1 ? (
          <ul className="account-list">{groups[0].loans.map(row)}</ul>
        ) : (
          groups.map((group) => (
            <div key={group.clientId} className="savings-accounts-client">
              <h3>{translateWith("Cliente {id}", { id: group.clientId })}</h3>
              {group.loans.length ? (
                <ul className="account-list">{group.loans.map(row)}</ul>
              ) : (
                <p className="savings-accounts-empty">{t("Sin préstamos.")}</p>
              )}
            </div>
          ))
        ))}
    </section>
  );
}
