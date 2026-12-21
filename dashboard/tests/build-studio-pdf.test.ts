import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildStudioPdf } from "@/lib/pdf/build-studio-pdf";
import { PAGE_H, PAGE_W, PdfPainter } from "@/lib/pdf/pdf-kit";

function expectPdf(bytes: Uint8Array) {
  expect(bytes.byteLength).toBeGreaterThan(1000);
  expect(Buffer.from(bytes.subarray(0, 4)).toString("utf8")).toBe("%PDF");
}

describe("buildStudioPdf", () => {
  it("builds SPO, SK, and Form PDFs from Studio payloads", { timeout: 30_000 }, async () => {
    expectPdf(
      await buildStudioPdf("spo", {
        title: "SPO Uji",
        doc_no: "001/SPO/UJI/2026",
        sections: {
          "1. Pengertian": "Definisi uji.",
          "2. Tujuan": "Tujuan uji.",
        },
      })
    );
    expectPdf(
      await buildStudioPdf("sk", {
        no_sk: "001/SK-DIR/XI/2026",
        tentang: "Uji SK",
        menimbang: ["bahwa uji diperlukan;"],
        mengingat: ["UU 17/2023;"],
        diktum: [{ label: "KESATU", isi: "Menetapkan uji." }],
      })
    );
    expectPdf(
      await buildStudioPdf("form", {
        title: "Form Uji",
        form_code: "FORM-UJI",
        starkes_ref: "STARKES SKP 1",
        unit: "IGD",
        instructions: "Isi lengkap.",
        sections: [{ title: "Checklist", rows: [{ item: "Identitas", options: "[  ] Ya" }] }],
      })
    );
  });
  it("uses the MLD-DES-001 page: F4 portrait with the bundled narrow font", { timeout: 30_000 }, async () => {
    expect(PAGE_W).toBeCloseTo(609.45, 1);
    expect(PAGE_H).toBeCloseTo(935.43, 1);
    const pdf = await PDFDocument.load(await buildStudioPdf("sk", { tentang: "Uji" }));
    const { width, height } = pdf.getPage(0).getSize();
    expect([width, height].map((v) => Math.round(v))).toEqual([609, 935]);
    const painter = new PdfPainter(); await painter.init();
    expect(painter.font.name).toContain("MelindaNarrow");
    expect(painter.contentW).toBeCloseTo(PAGE_W - (7 * 72) / 2.54, 1);
  });
  it("keeps ligatures apart so ti and fi survive text extraction", { timeout: 30_000 }, async () => {
    const painter = new PdfPainter(); await painter.init();
    // One glyph per character: four hex digits each.
    for (const word of ["Patient", "identifikasi", "file"]) expect(painter.font.encodeText(word).asString()).toHaveLength(word.length * 4);
  });
});
