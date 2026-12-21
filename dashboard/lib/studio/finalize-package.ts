import { DirectorApiError } from "../director/director-api";
import type { RequirementRegister } from "../starkes/requirements";
import { evaluatePackage, packageRevisionHash } from "./assemble-package";
import type { StudioPackage } from "./contracts";
import { validDocumentDate } from "./rules";
import type { SourceSnapshot } from "./source-snapshot";
import type { StudioActor, StudioStore } from "./store";
import { seriesByDocument, type NumberSeries, type UnitCodes } from "./numbering";

export { allocateNumber, formatDocumentNumber, seriesByDocument, seriesIdFor, type NumberSeries, type UnitCodes } from "./numbering";
export type FinalizationContext = { source: SourceSnapshot; register: RequirementRegister; series: NumberSeries[]; unitCodes: UnitCodes; verifyEvidenceRef?: (ref: string, pkg: StudioPackage, signedAt: string) => boolean | Promise<boolean> };
export function requireDirector(actor: StudioActor): void {
  if (actor.role !== "director") throw new DirectorApiError(403, "Hanya Direktur yang dapat memfinalisasi dokumen.");
}

/** Validate reviewed content using prospective publication fields, before allocating numbers. */
export function checkFinalization(pkg: StudioPackage, context: FinalizationContext, issueDate: string, actor: StudioActor): void {
  requireDirector(actor);
  if (!validDocumentDate(issueDate)) throw new DirectorApiError(422, "Tanggal penetapan tidak valid.");
  seriesByDocument(pkg.documents, context.unitCodes);
  if (!pkg.review || pkg.review.hash !== packageRevisionHash(pkg)) throw new DirectorApiError(422, "Review substansi belum sesuai revisi.");
  if (context.source.facts.some((f) => pkg.requiredFactKeys.includes(f.key) && f.effectiveFrom !== null && f.effectiveFrom > issueDate)) throw new DirectorApiError(422, "Tanggal penetapan mendahului sumber yang berlaku.");
  const prospective = structuredClone(pkg);
  prospective.documents.forEach((d) => { d.number = "PENDING-ALLOCATION"; d.issueDate = issueDate; });
  // Publication metadata is assigned by the Director, after the content review.
  prospective.review = null;
  const blockers = evaluatePackage(prospective, context.source, context.register).filter((i) => i.severity === "blocker");
  if (blockers.length) throw new DirectorApiError(422, blockers.map((i) => i.message).join(" "));
}

export function finalizePackage(store: StudioStore, id: string, expectedRevision: number, requestId: string, issueDate: string, actor: StudioActor): Promise<StudioPackage> {
  return store.finalize(id, expectedRevision, requestId, issueDate, actor);
}
