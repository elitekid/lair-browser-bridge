import { describe, it, expect } from "vitest";
import { accessibleName, autocompleteHint, buildPageRead, fieldExpectation, inferRole, normalizeText, truncateText } from "../../src/compute/pageRead";
import type { RawElement } from "../../src/compute/pageRead";

const element: RawElement = {
  ref: "e1", tag: "div", visible: true, box: { x: 2.5, y: 1.4, w: 10.1, h: 4.8 },
};

describe("page read", () => {
  it("uses explicit roles first, followed by implicit roles", () => {
    expect(inferRole({ ...element, tag: "button", roleAttr: "  switch checkbox " })).toBe("switch");
    expect(inferRole({ ...element, tag: "a", href: "" })).toBe("link");
    expect(inferRole({ ...element, tag: "a" })).toBe("generic");
    expect(inferRole({ ...element, contentEditable: true })).toBe("textbox");
    expect(inferRole({ ...element, tag: "select" })).toBe("combobox");
    expect(inferRole({ ...element, tag: "select", multiple: true })).toBe("listbox");
    expect(inferRole({ ...element, tag: "select", size: 4 })).toBe("listbox");
    for (const [type, role] of [
      ["search", "searchbox"], ["", "textbox"], ["password", "textbox"], ["range", "slider"],
      ["submit", "button"], ["radio", "radio"], ["checkbox", "checkbox"], ["number", "spinbutton"],
      ["hidden", "generic"], ["file", "button"],
    ]) {
      expect(inferRole({ ...element, tag: "input", type })).toBe(role);
    }
  });

  it("chooses the first nonblank name and bounds its length", () => {
    expect(accessibleName({
      ...element, ariaLabel: " \t", labelledByText: " Save\n  changes ", labelText: "Discard",
    })).toBe("Save changes");
    expect(accessibleName({ ...element, ariaLabel: "Close", labelledByText: "Dismiss dialog" })).toBe("Dismiss dialog");
    expect(accessibleName({ ...element, tag: "input", type: "submit", value: "Save" })).toBe("Save");
    expect(accessibleName({ ...element, tag: "input", value: "Typed", placeholder: " Name " })).toBe("Name");
    expect(accessibleName({ ...element, title: "x".repeat(199) + "😀" })).toBe("x".repeat(199));
    expect(accessibleName(element)).toBe("");
  });

  it("falls back to aria-label when labelled-by text is missing or blank", () => {
    expect(accessibleName({ ...element, ariaLabel: "Close" })).toBe("Close");
    expect(accessibleName({ ...element, ariaLabel: "Close", labelledByText: " \t\n" })).toBe("Close");
  });

  it("normalizes lines and keeps one blank line", () => {
    expect(normalizeText(" \r\n a\t  b \r\n \n\n c ")).toBe("a b\n\nc");
    expect(normalizeText(" \t\n")).toBe("");
  });

  it("truncates without splitting surrogate pairs", () => {
    expect(truncateText("a😀b", 2)).toEqual({ text: "a", truncated: true });
    expect(truncateText("a😀", 3)).toEqual({ text: "a😀", truncated: false });
    expect(truncateText("a", 0)).toEqual({ text: "", truncated: true });
  });

  it("rounds boxes, filters hidden elements, and omits absent fields and passwords", () => {
    const url = "https://example.com";
    const signals = {
      url, finalUrl: url, title: "Title", textSample: "", hasPasswordField: true, hasCaptchaFrame: false,
    };
    const raw = {
      url, title: signals.title, text: "  Hello world  ",
      elements: [
        { ...element, visible: false, disabled: false, value: "", checked: false },
        { ...element, ref: "e2", tag: "input", type: "password", value: "secret" },
      ],
    };
    const result = buildPageRead(raw, { maxChars: 5, includeHidden: false }, signals, 200);
    expect(result).toStrictEqual({
      url, title: "Title", text: "Hello", truncated: true, status: 200, signals,
      elements: [{ ref: "e2", role: "textbox", name: "", type: "password", box: { x: 3, y: 1, w: 10, h: 5 } }],
    });
    const all = buildPageRead(raw, { maxChars: 20, includeHidden: true }, signals);
    expect(all).not.toHaveProperty("status");
    expect(all.elements.map(({ ref }) => ref)).toEqual(["e1", "e2"]);
    expect(all.elements[0]).toMatchObject({ disabled: false, checked: false, value: "" });
  });

  it("keeps hidden file inputs and reports type, autocomplete, multiple, draggable and hidden", () => {
    const url = "https://example.com";
    const signals = { url, finalUrl: url, title: "", textSample: "", hasPasswordField: false, hasCaptchaFrame: false };
    const raw = {
      url, title: "", text: "",
      elements: [
        { ...element, ref: "e1", tag: "input", type: "file", visible: false, multiple: true, value: "C:\\fakepath\\a.txt" },
        { ...element, ref: "e2", tag: "input", type: "text", visible: false },
        { ...element, ref: "e3", tag: "input", type: "email", autocomplete: "  Section-a\n  EMAIL ", multiple: false },
        { ...element, ref: "e4", draggable: true, autocomplete: " " },
        { ...element, ref: "e5", tag: "select", type: "select-one" },
      ],
    };
    const result = buildPageRead(raw, { maxChars: 10, includeHidden: false }, signals);
    expect(result.elements).toStrictEqual([
      { ref: "e1", role: "button", name: "", value: "C:\\fakepath\\a.txt", type: "file", multiple: true, hidden: true, box: { x: 3, y: 1, w: 10, h: 5 } },
      { ref: "e3", role: "textbox", name: "", type: "email", autocomplete: "section-a email", box: { x: 3, y: 1, w: 10, h: 5 } },
      { ref: "e4", role: "generic", name: "", draggable: true, box: { x: 3, y: 1, w: 10, h: 5 } },
      { ref: "e5", role: "combobox", name: "", box: { x: 3, y: 1, w: 10, h: 5 } },
    ]);
    expect(buildPageRead(raw, { maxChars: 10, includeHidden: true }, signals).elements[1]).toMatchObject({ ref: "e2", hidden: true });
    expect(autocompleteHint("x".repeat(250))).toHaveLength(200);
    expect(autocompleteHint(undefined)).toBeUndefined();
  });
});

describe("fieldExpectation", () => {
  it("normalises given keys by the PageRead rules and skips the check when none is given", () => {
    expect(fieldExpectation(undefined)).toBeNull();
    expect(fieldExpectation({})).toBeNull();
    expect(fieldExpectation({ type: "Password" })).toEqual({ type: "password" });
    // type is only lower-cased, like PageRead (a page-set " text" is not a plain "text").
    expect(fieldExpectation({ type: " Text " })).toEqual({ type: " text " });
    expect(fieldExpectation({ autocomplete: "  Section-A   Username " })).toEqual({ autocomplete: "section-a username" });
    expect(fieldExpectation({ type: "", autocomplete: "  " })).toEqual({ type: "", autocomplete: "" });
    expect(fieldExpectation({ autocomplete: "x".repeat(250) })?.autocomplete).toHaveLength(200);
    // A PageRead value sent back reads the same, also when the 200-character cut ends on a space.
    const cut = autocompleteHint("x".repeat(199) + " y");
    expect(cut).toBe("x".repeat(199));
    expect(fieldExpectation({ autocomplete: cut })?.autocomplete).toBe(cut);
    // A raw attribute value sent as it is goes through the same steps as the attribute (300-character cut first).
    const raw = "section-a" + " ".repeat(300) + "username";
    expect(fieldExpectation({ autocomplete: raw })?.autocomplete).toBe(autocompleteHint(raw.trim().slice(0, 300)));
    expect(fieldExpectation({ autocomplete: raw })?.autocomplete).toBe("section-a");
  });
});
