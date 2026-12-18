import { LIMITS } from "../protocol";

/** PROTOCOL 2.9: the address without user name or password; anything that is not a URL is kept as is. */
export function cleanUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/** Image type from its first bytes (PROTOCOL 2.9 keeps png, jpeg, gif and webp as they are); null for any other. */
export function sniffImage(head: number[]): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const at = (offset: number, bytes: number[]) => bytes.every((byte, i) => head[offset + i] === byte);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  return null;
}

/**
 * PROTOCOL 2.9 image plan: size within the longer-side limit (whole pixels, at least 1) and whether to encode again
 * (scaled down, or not a kept type). An encoded image is jpeg when the source was jpeg, otherwise png.
 */
export function imagePlan(width: number, height: number, sourceType: string | null, maxSide: number = LIMITS.shareImageMaxSide):
  { width: number; height: number; encode: "image/png" | "image/jpeg" | null } {
  const scale = Math.min(1, maxSide / Math.max(width, height, 1));
  const size = scale < 1 ?
    { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) } : { width, height };
  if (scale === 1 && sourceType) return { ...size, encode: null };
  return { ...size, encode: sourceType === "image/jpeg" ? "image/jpeg" : "image/png" };
}

/** PROTOCOL 2.9 selection: tidies the markdown the page gave (line ends, blank lines, outer space) and cuts it to maxChars. */
export function tidyMarkdown(raw: string, maxChars: number = LIMITS.shareTextMaxChars): { markdown: string; truncated: boolean } {
  // Line by line: a regex for trailing spaces backtracks on long runs of spaces (quadratic).
  const text = raw.replace(/\r\n?/g, "\n").split("\n").map(line => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= maxChars) return { markdown: text, truncated: false };
  return { markdown: text.slice(0, maxChars), truncated: true };
}

/** Text of a single line (heading, link text): spaces collapsed and cut to maxChars. */
export function oneLine(text: string, maxChars: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}
