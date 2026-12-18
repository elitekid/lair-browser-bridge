type RawPage = import("../compute/pageRead").RawPage;

/** Runs inside the page via Runtime.evaluate (serialised with toString), so it must not reference imports. */
export function collectPage({ includeHidden, maxElements, maxElementText }:
  { includeHidden: boolean; maxElements: number; maxElementText: number }): RawPage {
  const elements: RawPage["elements"] = [];
  const labelTexts = new WeakMap<Element, string>();
  const roles = "button link checkbox radio tab menuitem menuitemcheckbox menuitemradio option switch combobox textbox searchbox slider spinbutton listbox treeitem".split(" ");
  const selector = "a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable]:not([contenteditable=false]),[onclick],[tabindex]:not([tabindex='-1']),[draggable=true i]";
  function collect(el: HTMLElement, role: string | undefined) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0 && style.visibility === "visible" &&
      style.display !== "none" && Number(style.opacity) > 0 &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    // A file input hidden behind a styled button still takes page.upload, so it stays (PROTOCOL 2.5 PageRead).
    if (!includeHidden && !visible && !(el.localName === "input" && (el as HTMLInputElement).type === "file")) return;

    const attr = (key: string) => el.getAttribute(key) ?? undefined;
    const ref = "e" + (elements.length + 1);
    el.setAttribute("data-lair-ref", ref);
    const field = el as HTMLInputElement;
    const labelled = (attr("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
    const root = el.getRootNode() as Document | ShadowRoot;
    let labelledByText = "";
    for (const id of labelled) {
      if (labelledByText.length >= maxElementText) break;
      const target = root.getElementById(id);
      if (!target) continue;

      let label = labelTexts.get(target);
      if (label === undefined) {
        label = (target.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, maxElementText);
        labelTexts.set(target, label);
      }
      if (label) {
        const separator = labelledByText ? " " : "";
        labelledByText += (separator + label).slice(0, maxElementText - labelledByText.length);
      }
    }
    // A page may shadow .type with any value (a getter too): read it once, and only a string is a type
    // (expectField reads it the same way).
    const type: unknown = field.type;
    elements.push({
      ref, tag: el.localName, roleAttr: role,
      type: typeof type === "string" ? type : undefined,
      // localName, not instanceof: an element made in another same-origin frame and moved here keeps working.
      ...(el.localName === "select" && { multiple: (el as HTMLSelectElement).multiple, size: (el as HTMLSelectElement).size }),
      ...(el.localName === "input" && (type === "file" || type === "email") && { multiple: field.multiple }),
      // Capped here so a long attribute is not carried to the service worker; pageRead trims it to LIMITS.nameMaxChars.
      autocomplete: attr("autocomplete")?.trim().slice(0, maxElementText),
      draggable: attr("draggable")?.toLowerCase() === "true" || undefined,
      ariaLabel: attr("aria-label"),
      labelledByText: labelledByText || undefined,
      labelText: field.labels ? Array.from(field.labels, label => label.textContent).join(" ") : undefined,
      placeholder: attr("placeholder"), title: attr("title"), alt: attr("alt") ?? el.querySelector("img")?.alt,
      text: (el.innerText ?? el.textContent ?? "").trim().slice(0, maxElementText),
      // Form controls only (custom elements may be fields too): a draggable card or list item is not a field.
      value: /^(input|textarea|select|button)$|-/.test(el.localName) && typeof field.value === "string" ? field.value : undefined, checked: field.matches("input[type=checkbox],input[type=radio]") ? field.checked :
        el.hasAttribute("aria-checked") ? attr("aria-checked") === "true" : undefined,
      disabled: el.matches(":disabled") || attr("aria-disabled") === "true" || undefined,
      href: el instanceof HTMLAnchorElement ? el.href : undefined, contentEditable: el.isContentEditable,
      box: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      visible,
    });
  }

  function visit(root: Document | ShadowRoot) {
    root.querySelectorAll<HTMLElement>("*").forEach(el => {
      el.removeAttribute("data-lair-ref");
      const role = el.getAttribute("role") ?? undefined;
      if (elements.length < maxElements && (el.matches(selector) || roles.includes(role ?? ""))) collect(el, role);
      if (el.shadowRoot) visit(el.shadowRoot);
    });
  }
  visit(document);
  return { url: location.href, title: document.title, elements,
    text: (includeHidden ? document.body?.textContent : document.body?.innerText) ?? "" };
}
