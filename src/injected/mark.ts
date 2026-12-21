// Sent separately via invoke(). Timer, capture depth and the effect controls survive renewals on the host.
type Host = HTMLElement & {
  version?: number;
  expiry?: number;
  hiddenShots?: number;
  pulse?: (x: number | null, y: number | null) => void;
  stopFx?: () => void;
};
type Timing = { idleMs: number; glowInMs: number; glowOutMs: number; rippleMs: number };

/**
 * PROTOCOL 3 in-use mark: 2px edge, hanging tag, an inner glow that fades in while AI input keeps coming and out
 * after `idleMs`, and a ripple where a click landed. Only opacity and transform animate, and nothing runs while idle.
 */
export function markPage({ label, color, expireMs, timing }: { label: string; color: string; expireMs: number; timing: Timing }) {
  const root = document.documentElement;
  if (!root) return;
  // Bump when the host's build changes: a mark left by an earlier extension build is replaced, not renewed forever.
  const version = 2;
  let host = root.querySelector<Host>(":scope > lair-mark");
  if (host && host.version !== version) {
    clearTimeout(host.expiry);
    host.stopFx?.();
    host.remove();
    host = null;
  }
  if (!host) {
    const mark = host = document.createElement("lair-mark") as Host;
    mark.version = version;
    const style = (node: HTMLElement, rules: Record<string, string>) => {
      for (const [key, value] of Object.entries(rules)) node.style.setProperty(key, value, "important");
    };
    mark.setAttribute("aria-hidden", "true");
    style(mark, { all: "initial", position: "fixed", inset: "0", display: "block", margin: "0", padding: "0",
      "pointer-events": "none", "z-index": "2147483647", contain: "strict", background: "none",
      animation: "none", transition: "none" });
    const shadow = mark.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("span::before { content: attr(data-label) }");
    shadow.adoptedStyleSheets = [sheet];
    const sides = [["top", "bottom"], ["bottom", "top"], ["left", "right"], ["right", "left"]];
    const strip = (side: string, opposite: string, size: string, extra: Record<string, string>) => {
      const node = document.createElement("div");
      style(node, { position: "absolute", inset: "0", [opposite]: "auto",
        [side === "top" || side === "bottom" ? "height" : "width"]: size, ...extra });
      shadow.append(node);
      return node;
    };
    // Inner glow: gradients painted once; only their opacity changes.
    const glow = sides.map(([side, opposite]) => strip(side, opposite, "44px",
      { background: `linear-gradient(to ${opposite}, ${color}66, ${color}00)`, "will-change": "opacity" }));
    for (const [side, opposite] of sides) strip(side, opposite, "2px", { background: color });
    const ring = document.createElement("div");
    style(ring, { position: "absolute", top: "0", left: "0", width: "112px", height: "112px", "border-radius": "50%",
      border: `3px solid ${color}`, background: `${color}26`, "box-sizing": "border-box", "will-change": "transform, opacity" });
    shadow.append(ring);
    const tag = document.createElement("span");
    tag.dataset.label = label;
    style(tag, { position: "absolute", top: "0", left: "50%", transform: "translateX(-50%)",
      "border-radius": "0 0 8px 8px", padding: "1px 10px 3px", font: "600 12px/18px system-ui",
      "white-space": "nowrap", background: color, color: "white" });
    shadow.append(tag);
    // Animated properties stay out of the !important rules above: an !important inline value beats the animation.
    for (const node of [...glow, ring]) node.style.opacity = "0";
    // The edge and tag stand even if the effect setup below fails on an odd page.
    root.append(mark);

    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let fades: Animation[] = [];
    let lit = false;
    let idle = 0;
    let done = 0;
    let range = [0, 0];
    const cancel = () => {
      clearTimeout(done);
      for (const fade of fades) fade.cancel();
      fades = [];
    };
    const fade = (to: number, duration: number) => {
      // Start where a fade still running left off (input during a fade-out turns it back without a jump). The
      // eased progress comes from the animation itself, so the page's styles are never recomputed for it.
      const progress = fades[0]?.effect?.getComputedTiming().progress;
      const from = typeof progress === "number" ? range[0] + (range[1] - range[0]) * progress : to ? 0 : 1;
      range = [from, to];
      cancel();
      for (const node of glow) node.style.opacity = "0";
      const list = fades = glow.map(node => node.animate([{ opacity: from }, { opacity: to }],
        { duration: duration * Math.abs(to - from), easing: "ease-out", fill: "forwards" }));
      // A finished fade-out leaves nothing behind; the static opacity 0 is the idle state. A timer, not the finished
      // promise: that waits for a rendering update, and a page that went hidden mid-fade has none.
      if (!to) done = window.setTimeout(() => { if (fades === list) cancel(); }, duration * Math.abs(to - from));
    };
    const settle = () => {
      lit = false;
      if (reduce.matches) {
        cancel();
        for (const node of glow) node.style.opacity = "0";
      } else if (fades.length || glow[0].style.opacity !== "0") fade(0, timing.glowOutMs);
    };
    mark.pulse = (x, y) => {
      clearTimeout(idle);
      idle = window.setTimeout(settle, timing.idleMs);
      if (reduce.matches) {
        for (const node of glow) node.style.opacity = "1";
        lit = true;
        return;
      }
      if (!lit) {
        lit = true;
        fade(1, timing.glowInMs);
      }
      if (x === null || y === null) return;
      for (const item of ring.getAnimations()) item.cancel();
      const at = `translate(${Math.round(x - 56)}px, ${Math.round(y - 56)}px)`;
      ring.animate([{ transform: `${at} scale(0.2)`, opacity: 0.95 }, { transform: `${at} scale(1)`, opacity: 0 }],
        { duration: timing.rippleMs, easing: "cubic-bezier(.2,.7,.3,1)" });
    };
    mark.stopFx = () => {
      clearTimeout(idle);
      cancel();
      for (const item of ring.getAnimations()) item.cancel();
    };
  }
  const current = host;
  clearTimeout(current.expiry);
  current.expiry = window.setTimeout(() => { current.stopFx?.(); current.remove(); }, expireMs);
}

/** After an AI input on the page: glow, and a ripple at (x, y) for a click. No mark, no effect. */
export function markPulse({ x, y }: { x: number | null; y: number | null }) {
  document.querySelector<Host>(":root > lair-mark")?.pulse?.(x, y);
}

export function unmarkPage() {
  const host = document.querySelector<Host>(":root > lair-mark");
  clearTimeout(host?.expiry);
  host?.stopFx?.();
  host?.remove();
}

export function captureVisibility(hide: boolean) {
  const host = document.querySelector<Host>(":root > lair-mark");
  if (!host) return;
  host.hiddenShots = Math.max(0, (host.hiddenShots ?? 0) + (hide ? 1 : -1));
  host.style.setProperty("display", host.hiddenShots ? "none" : "block", "important");
}
