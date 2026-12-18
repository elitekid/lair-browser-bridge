import { LIMITS, type Box, type FieldExpect, type PageElement, type PageRead, type PageSignals } from "../protocol";

/** One candidate element as collected in the page (src/injected/collectPage.ts). Already carries its data-lair-ref. */
export type RawElement = {
  ref: string; // "e1", "e2"… (assigned in the page, DOM order)
  tag: string; // lower-case tag name
  roleAttr?: string; // explicit role="" attribute
  type?: string; // input type
  multiple?: boolean; // <select multiple>, <input multiple>
  size?: number; // <select size>
  ariaLabel?: string;
  labelledByText?: string; // text of aria-labelledby targets
  labelText?: string; // text of <label for> / wrapping <label>
  placeholder?: string;
  title?: string;
  alt?: string; // alt of an <img> inside, or own alt
  text?: string; // innerText (trimmed by the page to ≤ 300 chars)
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  contentEditable?: boolean;
  autocomplete?: string; // raw autocomplete attribute
  draggable?: boolean; // draggable="true" attribute
  box: Box; // getBoundingClientRect in CSS px, viewport-relative
  visible: boolean; // has size, not visibility:hidden/display:none, opacity>0
};

export type RawPage = {
  url: string;
  title: string;
  text: string; // document.body.innerText (or textContent when includeHidden)
  elements: RawElement[];
};

export type ReadOptions = { maxChars: number; includeHidden: boolean };

/** Implicit/explicit ARIA role of an element: button, link, textbox, checkbox, radio, combobox, listbox, slider, switch, tab, menuitem, option, searchbox, spinbutton, generic… */
export function inferRole(el: RawElement): string {
  const explicit = el.roleAttr?.trim().split(/\s+/)[0];
  if (explicit) return explicit;

  switch (el.tag) {
    case "a":
      if (el.href !== undefined) return "link";
      break;
    case "button":
    case "summary": return "button";
    case "textarea": return "textbox";
    case "select": return el.multiple || (el.size ?? 0) > 1 ? "listbox" : "combobox";
    case "input":
      switch (el.type) {
        case "button":
        case "submit":
        case "reset":
        case "image":
        case "file": return "button";
        case "checkbox": return "checkbox";
        case "radio": return "radio";
        case "range": return "slider";
        case "number": return "spinbutton";
        case "search": return "searchbox";
        case undefined:
        case "":
        case "text":
        case "email":
        case "password":
        case "tel":
        case "url": return "textbox";
      }
      break;
  }
  return el.contentEditable ? "textbox" : "generic";
}

/** Accessible-name approximation: labelledby > aria-label > label > (text | value for buttons) > alt > title > placeholder. Collapsed whitespace, ≤ LIMITS.nameMaxChars. */
export function accessibleName(el: RawElement): string {
  // A file input's value is the picked file name (C:\fakepath\...), not a name.
  const buttonValue = inferRole(el) === "button" && el.type !== "password" && el.type !== "file" ? el.value : undefined;
  const candidates = [
    el.labelledByText, el.ariaLabel, el.labelText, el.text, buttonValue, el.alt, el.title, el.placeholder,
  ];
  for (const candidate of candidates) {
    const name = candidate?.replace(/\s+/g, " ").trim();
    if (name) return truncateText(name, LIMITS.nameMaxChars).text;
  }
  return "";
}

/** Collapse runs of spaces/tabs, trim each line, drop blank-line runs beyond one, trim. */
export function normalizeText(s: string): string {
  return s.replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Cut to maxChars on a character boundary (never split a surrogate pair). */
export function truncateText(s: string, maxChars: number): { text: string; truncated: boolean } {
  const end = Math.max(0, Math.floor(maxChars));
  if (s.length <= end) return { text: s, truncated: false };
  const before = s.charCodeAt(end - 1);
  const after = s.charCodeAt(end);
  const splitPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return { text: s.slice(0, splitPair ? end - 1 : end), truncated: true };
}

/** Hidden file inputs still come back: pages usually hide them behind a styled button, and page.upload needs the ref. */
function kept(el: RawElement, includeHidden: boolean): boolean {
  return includeHidden || el.visible || (el.tag === "input" && el.type === "file");
}

/** autocomplete attribute as tokens: trimmed, lower-case, single spaces, ≤ LIMITS.nameMaxChars; undefined when empty. */
export function autocompleteHint(raw: string | undefined): string | undefined {
  const hint = raw?.replace(/\s+/g, " ").trim().toLowerCase();
  // trimEnd after the cut: the result reads back the same through this function (expectField sends it back).
  return hint ? truncateText(hint, LIMITS.nameMaxChars).text.trimEnd() : undefined;
}

/**
 * PROTOCOL 2.5 expectField, normalised by the PageRead rules: type lower-case, autocomplete as autocompleteHint
 * ("" when that leaves nothing, meaning the field must have none). Only given keys stay; null when none is given (no check).
 */
export function fieldExpectation(expect: FieldExpect | undefined): FieldExpect | null {
  if (!expect) return null;
  const out: FieldExpect = {};
  if (expect.type !== undefined) out.type = expect.type.toLowerCase();
  // The same steps as the attribute goes through (collectPage cuts the trimmed raw value first, then autocompleteHint).
  if (expect.autocomplete !== undefined) {
    out.autocomplete = autocompleteHint(expect.autocomplete.trim().slice(0, LIMITS.readElementTextMax)) ?? "";
  }
  return out.type === undefined && out.autocomplete === undefined ? null : out;
}

/**
 * Builds the PageRead result.
 * - text = truncateText(normalizeText(raw.text), maxChars)
 * - elements: keep visible ones and file inputs (or all when includeHidden), map to PageElement (role, name, optional fields only when present),
 *   round box values to integers, keep the page's ref, keep DOM order.
 */
export function buildPageRead(raw: RawPage, opts: ReadOptions, signals: PageSignals, status?: number): Omit<PageRead, "documentId"> {
  const elements = raw.elements.filter((el) => kept(el, opts.includeHidden)).map((el): PageElement => {
    const autocomplete = autocompleteHint(el.autocomplete);
    const { x, y, w, h } = el.box;
    const box: Box = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
    return {
      ref: el.ref,
      role: inferRole(el),
      name: accessibleName(el),
      box,
      ...(el.value !== undefined && el.type !== "password" && { value: el.value }),
      ...(el.checked !== undefined && { checked: el.checked }),
      ...(el.disabled !== undefined && { disabled: el.disabled }),
      ...(el.href !== undefined && { href: el.href }),
      ...(el.tag === "input" && el.type && { type: el.type.toLowerCase() }),
      ...(autocomplete && { autocomplete }),
      ...(el.multiple && { multiple: true as const }),
      ...(el.draggable && { draggable: true as const }),
      ...(!el.visible && { hidden: true as const }),
    };
  });
  return {
    url: raw.url,
    title: raw.title,
    ...truncateText(normalizeText(raw.text), opts.maxChars),
    elements,
    signals,
    ...(status !== undefined && { status }),
  };
}
