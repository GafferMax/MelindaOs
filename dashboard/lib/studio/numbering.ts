import { DirectorApiError } from "../director/director-api";
import type { StudioDocument } from "./contracts";

/**
 * One counter of the RSIA document register. `nextSequence` is the next free number.
 * With `resetYearly`, `sequenceYear` is the year that counter belongs to: the first
 * document of a later year restarts at 1, and a document dated in an earlier year is refused.
 */
export type NumberSeries = {
  id: string; format: string; nextSequence: number | null; authority: "director" | "owner";
  sourceIds: string[]; reconciled: boolean;
  pad?: number; resetYearly?: boolean; sequenceYear?: number | null;
};

/** Unit name (as written on the document) to unit code in the number, per Pedoman Tata Naskah. */
export type UnitCodes = Record<string, string>;

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

/** Kinds numbered per unit, and the register family each one uses. */
const UNIT_FAMILY: Partial<Record<StudioDocument["kind"], string>> = { spo: "spo", form: "f", monitoring: "f", materi: "f" };

/** The register series a document draws its number from, or null when the register has none. */
export function seriesIdFor(doc: Pick<StudioDocument, "kind" | "unit" | "numberingUnit">, unitCodes: UnitCodes): string | null {
  if (doc.kind === "sk") return "sk";
  const family = UNIT_FAMILY[doc.kind];
  if (!family) return null;
  const code = doc.numberingUnit?.trim() || unitCodes[doc.unit.trim()];
  return code ? `${family}:${code}` : null;
}

export function seriesByDocument(docs: Pick<StudioDocument, "id" | "kind" | "unit" | "numberingUnit">[], unitCodes: UnitCodes): Record<string, string> {
  const result: Record<string, string> = {};
  for (const doc of docs) {
    const id = seriesIdFor(doc, unitCodes);
    if (!id) throw new DirectorApiError(422, `Register penomoran belum memiliki seri untuk dokumen ${doc.id} (unit "${doc.unit}").`);
    result[doc.id] = id;
  }
  return result;
}

function usable(series: NumberSeries): boolean {
  return series.reconciled && !!series.nextSequence && Number.isSafeInteger(series.nextSequence) && series.nextSequence >= 1 &&
    series.sourceIds.length > 0 && series.format.includes("{seq}") &&
    (!series.resetYearly || (Number.isSafeInteger(series.sequenceYear) && (series.sequenceYear ?? 0) > 2000));
}

/** Allocates the next number of `series` for a document issued on `issueDate`, and advances the counter in place. */
export function allocateNumber(series: NumberSeries, issueDate: string): string {
  if (!usable(series)) throw new DirectorApiError(422, "Register penomoran belum direkonsiliasi.");
  const year = Number(issueDate.slice(0, 4));
  if (series.resetYearly) {
    if (year < series.sequenceYear!) throw new DirectorApiError(422, "Tanggal penetapan berada pada tahun register yang sudah ditutup.");
    if (year > series.sequenceYear!) { series.sequenceYear = year; series.nextSequence = 1; }
  }
  const number = formatDocumentNumber(series, issueDate);
  series.nextSequence = series.nextSequence! + 1;
  return number;
}

export function formatDocumentNumber(series: NumberSeries, issueDate: string): string {
  if (!usable(series)) throw new DirectorApiError(422, "Register penomoran belum direkonsiliasi.");
  const roman = ROMAN[Number(issueDate.slice(5, 7)) - 1];
  const seq = String(series.nextSequence).padStart(series.pad ?? 3, "0");
  const result = series.format.replaceAll("{seq}", seq).replaceAll("{year}", issueDate.slice(0, 4)).replaceAll("{month}", roman ?? "{month}");
  if (/[{}]/.test(result)) throw new DirectorApiError(422, "Format penomoran tidak valid.");
  return result;
}
