import type { StudioDocument } from "../studio/contracts";
import { BODY_SIZE, COLORS, lineHeight, PdfPainter, SIGNATORY, wrapText } from "./pdf-kit";

const TABLE_SIZE = 10.5;
/** Unknown publication items stay as blanks to fill by hand (MLD-DES-001: no draft label). */
export const BLANK = "________________";
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
/** "2027-01-04" becomes "4 Januari 2027", the Tata Naskah date form. */
export function tanggalNaskah(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  return MONTHS[month - 1] ? `${day} ${MONTHS[month - 1]} ${year}` : iso;
}

/** Split tall rows rather than dropping wrapped lines at a page boundary. */
function drawTable(p: PdfPainter, headers: string[], rows: string[][]) {
  const width = p.contentW / headers.length;
  const lineH = lineHeight(TABLE_SIZE);
  function paint(lines: string[][], count: number, header = false) {
    const height = count * lineH + 8;
    lines.forEach((column, i) => {
      p.page.drawRectangle({ x: p.marginX + i * width, y: p.y - height, width, height, borderColor: COLORS.border, borderWidth: 0.5, color: header ? COLORS.lightBg : undefined });
      column.forEach((line, j) => p.page.drawText(line, { x: p.marginX + i * width + 4, y: p.y - 4 - TABLE_SIZE - j * lineH, size: TABLE_SIZE, font: header ? p.bold : p.font, color: COLORS.ink }));
    });
    p.y -= height;
  }
  const heading = headers.map((h) => wrapText(p.bold, h, TABLE_SIZE, width - 8));
  const headerLines = Math.max(...heading.map((h) => h.length));
  function repeatHeader() { p.ensureSpace(headerLines * lineH + 8 + 24); paint(heading, headerLines, true); }
  repeatHeader();
  for (const row of rows) {
    const wrapped = row.map((text) => wrapText(p.font, text, TABLE_SIZE, width - 8));
    const max = Math.max(...wrapped.map((c) => c.length));
    let offset = 0;
    while (offset < max) {
      let available = Math.floor((p.y - p.marginBottom - 24) / lineH);
      if (available < 1) { p.newPage(); repeatHeader(); available = Math.floor((p.y - p.marginBottom - 24) / lineH); }
      const count = Math.min(available, max - offset);
      paint(wrapped.map((c) => c.slice(offset, offset + count)), count);
      offset += count;
    }
  }
  p.gap(10);
}

/**
 * Studio documents in the MLD-DES-001 layout: F4, narrow sans 12 pt, spacing 1,15, no draft label.
 * `signatory` is the Director's verified name from the source snapshot; it falls back to the official constant.
 */
export async function buildStructuredStudioPdf(doc: StudioDocument, mode: "preview" | "final" | "manual-signature", signatory: string = SIGNATORY): Promise<Uint8Array> {
  const p = new PdfPainter(); await p.init();
  p.footerLabel = doc.number || doc.title;
  p.drawHospitalKop();
  for (const line of wrapText(p.bold, doc.title.toUpperCase(), BODY_SIZE, p.contentW)) p.drawCenteredText(line, BODY_SIZE, p.bold);
  p.gap(6);
  // A preview carries no draft label; its unpublished number and date stay blank (MLD-DES-001).
  const issued = mode === "final";
  p.drawMetaGrid([["Nomor dokumen", (issued && doc.number) || BLANK], ["Nomor revisi", doc.revision], ["Tanggal penetapan", issued && doc.issueDate ? tanggalNaskah(doc.issueDate) : BLANK], ["Unit pemilik", doc.unit]]);
  for (const section of doc.sections) {
    p.ensureSpace(45); p.drawWrapped(section.heading, BODY_SIZE, p.bold); p.gap(3);
    for (const block of section.blocks) {
      if (block.type === "text") p.drawWrapped(block.text, BODY_SIZE);
      else if (block.type === "list") block.items.forEach((item, i) => { p.drawWrapped(`${i + 1}. ${item}`, BODY_SIZE); p.gap(3); });
      else if (block.type === "input") { p.drawWrapped(`${block.label}: ${BLANK}`, BODY_SIZE); p.gap(6); }
      else drawTable(p, block.headers, block.rows);
      p.gap(6);
    }
  }
  p.ensureSpace(140); p.drawWrapped("Pengesahan", BODY_SIZE, p.bold);
  p.drawWrapped(`Ditetapkan di Kediri, ${issued && doc.issueDate ? tanggalNaskah(doc.issueDate) : BLANK}`, BODY_SIZE);
  p.drawWrapped(doc.authority === "director" ? "Direktur RSIA Melinda DHAI" : "Pemilik RSIA Melinda DHAI", BODY_SIZE);
  p.gap(56);
  p.drawWrapped(doc.authority === "director" ? signatory : BLANK, BODY_SIZE, p.bold);
  return p.save();
}
