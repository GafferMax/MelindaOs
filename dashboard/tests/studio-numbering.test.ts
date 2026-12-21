import { describe, expect, it } from "vitest";
import seeds from "@/data/studio/numbering-seeds.json";
import unitCodes from "@/data/studio/unit-codes.json";
import { allocateNumber, seriesByDocument, seriesIdFor, type NumberSeries } from "@/lib/studio/numbering";

const sk = (): NumberSeries => ({ id: "sk", format: "{seq}/SK/RSIA-M/{month}/{year}", pad: 3, resetYearly: true, sequenceYear: 2027, nextSequence: 1, authority: "director", sourceIds: ["tata-naskah"], reconciled: true });
const doc = (kind: "sk" | "spo" | "form" | "materi" | "monitoring" | "pedoman", unit: string, numberingUnit?: string) => ({ id: `${kind}-1`, kind, unit, numberingUnit });

describe("Studio number register", () => {
  it("formats_sk_per_pedoman_tata_naskah", () => {
    const series = sk();
    expect(allocateNumber(series, "2027-01-04")).toBe("001/SK/RSIA-M/I/2027");
    expect(allocateNumber(series, "2027-03-15")).toBe("002/SK/RSIA-M/III/2027");
    expect(series.nextSequence).toBe(3);
  });
  it("restarts_a_yearly_series_in_a_new_year", () => {
    const series = { ...sk(), nextSequence: 87 };
    expect(allocateNumber(series, "2028-01-02")).toBe("001/SK/RSIA-M/I/2028");
    expect(series).toMatchObject({ sequenceYear: 2028, nextSequence: 2 });
  });
  it("refuses_a_document_dated_in_a_closed_year", () => {
    expect(() => allocateNumber(sk(), "2026-12-30")).toThrow("tahun register yang sudah ditutup");
  });
  it("refuses_an_unreconciled_or_yearless_series", () => {
    expect(() => allocateNumber({ ...sk(), reconciled: false }, "2027-01-04")).toThrow("belum direkonsiliasi");
    expect(() => allocateNumber({ ...sk(), sequenceYear: null }, "2027-01-04")).toThrow("belum direkonsiliasi");
  });
  it("keeps_more_digits_than_pad_without_truncating", () => {
    const series: NumberSeries = { id: "spo:PONEK", format: "{seq}/PONEK/SPO/RSIA-M", pad: 3, nextSequence: 1005, authority: "director", sourceIds: ["x"], reconciled: true };
    expect(allocateNumber(series, "2027-01-04")).toBe("1005/PONEK/SPO/RSIA-M");
  });
  it("maps_documents_to_unit_series", () => {
    const codes = unitCodes.codes as Record<string, string>;
    expect(seriesIdFor(doc("sk", "Unit Laboratorium"), codes)).toBe("sk");
    expect(seriesIdFor(doc("spo", "Unit Laboratorium"), codes)).toBe("spo:Lab");
    expect(seriesIdFor(doc("form", "Unit Bedah Sentral"), codes)).toBe("f:UBS");
    expect(seriesIdFor(doc("monitoring", "Unit Bedah Sentral"), codes)).toBe("f:UBS");
    expect(seriesIdFor(doc("spo", "Unit tanpa kode", "KMKP"), codes)).toBe("spo:KMKP");
    expect(seriesIdFor(doc("spo", "Unit tanpa kode"), codes)).toBeNull();
    expect(seriesIdFor(doc("pedoman", "Unit Laboratorium"), codes)).toBeNull();
    expect(() => seriesByDocument([doc("spo", "Unit tanpa kode")], codes)).toThrow("belum memiliki seri");
  });
  it("seeds_open_sk_and_the_kmkp_series_only", () => {
    const list = seeds as NumberSeries[];
    expect(new Set(list.map((s) => s.id)).size).toBe(list.length);
    expect(list.filter((s) => s.reconciled).map((s) => s.id)).toEqual(["sk", "spo:KMKP", "f:KMKP"]);
    // Mirrors the production register after the Paket Identifikasi Pasien numbers were reserved (2026-12-21).
    expect(list.find((s) => s.id === "sk")).toMatchObject({ sequenceYear: 2027, nextSequence: 2, resetYearly: true });
    expect(list.find((s) => s.id === "spo:KMKP")?.nextSequence).toBe(2);
    expect(list.find((s) => s.id === "f:KMKP")?.nextSequence).toBe(4);
    for (const series of list) expect(series.format).toContain("{seq}");
  });
});
