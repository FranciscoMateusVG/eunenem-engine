import { toBlob } from "html-to-image";

export type ConviteDownloadFormat = "story";

const DOWNLOAD_DIMS: Record<ConviteDownloadFormat, { width: number; height: number }> = {
  story: { width: 400, height: 600 },
};

function slugifyFilenamePart(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildConviteDownloadFilename(displayName?: string | null): string {
  const trimmed = (displayName ?? "").trim();
  const safeName = trimmed ? slugifyFilenamePart(trimmed) : "";
  return safeName ? `convite-${safeName}.png` : "convite.png";
}

async function waitForNodeAssets(node: HTMLElement): Promise<void> {
  if (typeof document !== "undefined" && "fonts" in document) {
    await document.fonts.ready;
  }

  const images = Array.from(node.querySelectorAll("img"));
  await Promise.all(
    images.map(async (image) => {
      if (image.complete) {
        if ("decode" in image) {
          await image.decode().catch(() => undefined);
        }
        return;
      }

      await new Promise<void>((resolve) => {
        const done = () => {
          image.removeEventListener("load", done);
          image.removeEventListener("error", done);
          resolve();
        };
        image.addEventListener("load", done, { once: true });
        image.addEventListener("error", done, { once: true });
      });
    }),
  );
}

// ─── fonts ───────────────────────────────────────────────────────────
//
// aperture-fc1gz — left alone, html-to-image inlines EVERY @font-face the page
// declares (the Google Fonts sheet: 7 families x weights x unicode subsets,
// ~140 faces, a ~10MB SVG). WebKit silently drops the background image from
// an SVG that size, and phones pay for it in memory. The invite only needs
// the families it actually renders, in the weights it uses, Latin subset
// (Portuguese fits in U+0000-00FF).

const fontDataUrlCache = new Map<string, Promise<string>>();

function firstFamily(fontFamily: string): string {
  return (fontFamily.split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
}

function coversLatin(unicodeRange: string): boolean {
  if (!unicodeRange) return true;
  return /U\+0+-0*FF\b/i.test(unicodeRange);
}

/** 0 when the face covers a used weight, else how far the nearest one is. */
function weightDistance(ruleWeight: string, used: Set<string>): number {
  const bounds = (ruleWeight || "400")
    .replace("normal", "400")
    .replace("bold", "700")
    .split(/\s+/)
    .map(Number);
  const min = bounds[0] ?? 400;
  const max = bounds[1] ?? min;
  let best = Number.POSITIVE_INFINITY;
  for (const w of used) {
    const n = Number(w);
    best = Math.min(best, n < min ? min - n : n > max ? n - max : 0);
  }
  return best;
}

const sheetRulesCache = new Map<string, Promise<CSSRuleList | null>>();

function fetchSheetRules(href: string): Promise<CSSRuleList | null> {
  let cached = sheetRulesCache.get(href);
  if (!cached) {
    cached = fetch(href)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`css ${res.status}`))))
      .then((text) => {
        // Parse in a detached document: nothing applies to the page.
        const doc = document.implementation.createHTMLDocument("");
        const style = doc.createElement("style");
        style.textContent = text;
        doc.head.appendChild(style);
        return style.sheet?.cssRules ?? null;
      })
      .catch(() => {
        sheetRulesCache.delete(href);
        return null;
      });
    sheetRulesCache.set(href, cached);
  }
  return cached;
}

function fontDataUrl(url: string): Promise<string> {
  let cached = fontDataUrlCache.get(url);
  if (!cached) {
    cached = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`font ${res.status}`);
        return res.blob();
      })
      .then(
        (blob) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          }),
      );
    cached.catch(() => fontDataUrlCache.delete(url));
    fontDataUrlCache.set(url, cached);
  }
  return cached;
}

/**
 * @font-face CSS (fonts inlined as data URLs) for just what `node` renders,
 * or null to let html-to-image fall back to its own (embed everything) pass.
 */
async function buildFontEmbedCss(node: HTMLElement): Promise<string | null> {
  const usedWeights = new Map<string, Set<string>>();
  for (const el of [node, ...Array.from(node.querySelectorAll<HTMLElement>("*"))]) {
    const style = getComputedStyle(el);
    const family = firstFamily(style.fontFamily);
    if (!family) continue;
    const weights = usedWeights.get(family) ?? new Set<string>();
    weights.add(style.fontWeight);
    usedWeights.set(family, weights);
  }

  const rules: { rule: CSSFontFaceRule; base: string }[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    const base = sheet.href ?? document.baseURI;
    let sheetRules: CSSRuleList | null = null;
    try {
      sheetRules = sheet.cssRules;
    } catch {
      // Cross-origin (the Google Fonts sheet): CSSOM can't read it, so fetch
      // the CSS itself — fonts.googleapis.com serves it with CORS.
      if (sheet.href) sheetRules = await fetchSheetRules(sheet.href);
    }
    for (const rule of Array.from(sheetRules ?? [])) {
      if (rule instanceof CSSFontFaceRule) rules.push({ rule, base });
    }
  }

  // Per used family: its Latin faces at the nearest weight(s) — a family that
  // ships only 400 (Handlee, Patrick Hand) still gets embedded when drawn at
  // 500, like the browser synthesizes on screen.
  const candidates = new Map<string, { rule: CSSFontFaceRule; base: string; distance: number }[]>();
  const seen = new Set<string>();
  for (const { rule, base } of rules) {
    const family = firstFamily(rule.style.getPropertyValue("font-family"));
    const weights = usedWeights.get(family);
    if (!weights) continue;
    if (!coversLatin(rule.style.getPropertyValue("unicode-range"))) continue;
    if (seen.has(rule.cssText)) continue;
    seen.add(rule.cssText);
    const distance = weightDistance(rule.style.getPropertyValue("font-weight"), weights);
    candidates.set(family, [...(candidates.get(family) ?? []), { rule, base, distance }]);
  }
  const picked = [...candidates.values()].flatMap((faces) => {
    const nearest = Math.min(...faces.map((f) => f.distance));
    return faces.filter((f) => f.distance === nearest);
  });

  const css: string[] = [];
  for (const { rule, base } of picked) {
    const src = rule.style.getPropertyValue("src");
    const match = /url\((["']?)([^"')]+)\1\)/.exec(src);
    if (!match?.[2]) continue;
    const absolute = new URL(match[2], base).href;
    try {
      const dataUrl = await fontDataUrl(absolute);
      const decl = (prop: string) => {
        const value = rule.style.getPropertyValue(prop);
        return value ? `${prop}: ${value}; ` : "";
      };
      css.push(
        `@font-face { ${decl("font-family")}${decl("font-style")}${decl("font-weight")}` +
          `${decl("font-display")}${decl("unicode-range")}src: url("${dataUrl}"); }`,
      );
    } catch {
      // Missing face: the text falls back to the next family, as on screen.
    }
  }
  // Nothing matched (fonts we can't see): let html-to-image do its own pass.
  return css.length > 0 ? css.join("\n") : null;
}

/** Safari and every iOS browser (all WebKit underneath); not Chrome/Edge desktop. */
function isWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /AppleWebKit/.test(ua) && !/Chrome|Chromium|Android/.test(ua);
}

/** How the PNG reached the user. */
export type ConviteSaveResult = "shared" | "downloaded" | "cancelled";

/** Long enough for any browser (iOS included) to finish reading the blob. */
const REVOKE_DELAY_MS = 60_000;

export interface RenderConvitePngOptions {
  format?: ConviteDownloadFormat;
  node: HTMLElement | null;
}

/** Renders the (offscreen, scale-1) invite preview node to a PNG blob. */
export async function renderConvitePng({
  format = "story",
  node,
}: RenderConvitePngOptions): Promise<Blob> {
  if (!node) {
    throw new Error("A previa do convite nao esta pronta para download.");
  }

  await waitForNodeAssets(node);

  const dims = DOWNLOAD_DIMS[format];
  const fontEmbedCSS = await buildFontEmbedCss(node);
  const options = {
    cacheBust: true,
    canvasWidth: dims.width,
    canvasHeight: dims.height,
    pixelRatio: 2,
    ...(fontEmbedCSS === null ? {} : { fontEmbedCSS }),
  };
  // aperture-fc1gz — WebKit (every iOS browser, desktop Safari) draws the SVG
  // snapshot before decoding the images embedded in it, so the first render
  // comes out without the watercolor background. A throwaway pass warms its
  // decode cache; the second one is complete.
  if (isWebKit()) {
    await toBlob(node, options);
  }
  const blob = await toBlob(node, options);

  if (!blob) {
    throw new Error("Nao consegui gerar a imagem do convite.");
  }
  return blob;
}

function downloadViaAnchor(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // aperture-fc1gz — revoking synchronously after click() can cancel the
  // download before the browser (notably iOS Safari) has read the blob.
  window.setTimeout(() => URL.revokeObjectURL(href), REVOKE_DELAY_MS);
}

export interface SaveConvitePngOptions {
  blob: Blob;
  displayName?: string | null;
  /**
   * Phones: hand the PNG to the native share sheet when it accepts files —
   * on iOS that is the only path that offers "Salvar imagem" (Photos);
   * <a download> there lands in Files at best. Desktop keeps a plain download.
   */
  preferShare?: boolean;
}

/**
 * Hands an already-rendered PNG to the user.
 *
 * SAFARI ACTIVATION: navigator.share() needs the click's transient activation,
 * which an await before it (e.g. rendering the PNG) can consume. Render first
 * (renderConvitePng, e.g. when the preview opens) and call this from the click
 * handler with the blob in hand — share() is then the first thing awaited.
 */
export async function saveConvitePng({
  blob,
  displayName,
  preferShare = false,
}: SaveConvitePngOptions): Promise<ConviteSaveResult> {
  const filename = buildConviteDownloadFilename(displayName);

  if (preferShare && typeof navigator !== "undefined" && typeof navigator.share === "function") {
    const file = new File([blob], filename, { type: "image/png" });
    const shareData: ShareData = { files: [file] };
    let canShareFiles = false;
    try {
      canShareFiles = typeof navigator.canShare === "function" && navigator.canShare(shareData);
    } catch {
      canShareFiles = false;
    }
    if (canShareFiles) {
      try {
        await navigator.share(shareData);
        return "shared";
      } catch (error) {
        // The user closed the sheet: a normal outcome, not a failure.
        if (error instanceof DOMException && error.name === "AbortError") {
          return "cancelled";
        }
        // NotAllowedError (activation lost) or a rejected payload: still give
        // them the file via a regular download.
      }
    }
  }

  downloadViaAnchor(blob, filename);
  return "downloaded";
}

export interface DownloadConvitePngOptions {
  displayName?: string | null;
  format?: ConviteDownloadFormat;
  node: HTMLElement | null;
}

/** Desktop: render + download in one go. */
export async function downloadConvitePng({
  displayName,
  format = "story",
  node,
}: DownloadConvitePngOptions): Promise<void> {
  const blob = await renderConvitePng({ format, node });
  await saveConvitePng({ blob, displayName });
}
