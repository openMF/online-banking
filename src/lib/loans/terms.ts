import { translate, translateWith } from "../../i18n";
import type { Period, RatePeriod } from "./simulation";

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

/** "Mensual", "Cada 2 semanas": one payment every `every` `frequency`. */
export function frequencyText(every: number, frequency: Period) {
  const { one, many, name } = frequencies[frequency];
  return every === 1 ? translate(one) : translateWith(many, { [name]: every });
}

/** "6.65% anual", "50% mensual (equivale a 600% anual)", "Sin interés". */
export function rateText(
  rate: { perPeriod: number; per: RatePeriod; annual?: number },
  locale: string,
) {
  if (rate.perPeriod === 0) return translate("Sin interés");
  const number = (value: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value);
  const text = translateWith(rates[rate.per], { rate: number(rate.perPeriod) });
  // A rate per day, week or month also reads as a yearly one.
  return rate.per !== "year" && rate.per !== "term" && rate.annual
    ? `${text} ${translateWith("(equivale a {annual}% anual)", { annual: number(rate.annual) })}`
    : text;
}
