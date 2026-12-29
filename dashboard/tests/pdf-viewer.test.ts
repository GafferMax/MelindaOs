import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const html = readFileSync(join(process.cwd(), "public/kredensial/pdf-viewer.html"), "utf8");

// The page is static HTML with an inline script, so the function under test is read out of it.
const source = html.match(/const DOCUMENT_PREFIX[\s\S]*?\n    function showLoadError/)![0].replace(/\n    function showLoadError$/, "");
const documentUrl = runInNewContext(`(() => { ${source}; return documentUrl; })()`, {
  URL,
  window: { location: { origin: "https://dashboard.example" } },
}) as (raw: string | null) => string | null;

describe("credentialing PDF viewer", () => {
  it("opens documents of the credentialing API", () => {
    expect(documentUrl("/api/director/kredensial/01/Contoh.pdf")).toBe("/api/director/kredensial/01/Contoh.pdf");
    expect(documentUrl("https://dashboard.example/api/director/kredensial/01/Contoh.pdf")).toBe("/api/director/kredensial/01/Contoh.pdf");
  });

  it("opens nothing else", () => {
    for (const raw of [null, "", "/api/director/session", "/api/director/kredensial/../session", "//other.example/api/director/kredensial/a.pdf", "https://other.example/api/director/kredensial/a.pdf", "data:application/pdf,x"]) {
      expect(documentUrl(raw)).toBeNull();
    }
  });

  it("writes no value into the page as markup", () => {
    for (const [, value] of html.matchAll(/innerHTML\s*=\s*([^\n]*)/g)) expect(value).not.toMatch(/\$\{|`/);
  });
});
