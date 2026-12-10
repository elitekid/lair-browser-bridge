// Minimal chrome.* stand-in so the real dist/popup.html can be rendered for store screenshots.
// Sample state only: "connected" and three tabs. Used by render.mjs, never shipped.
(() => {
  const lang = new URLSearchParams(window.parent.location.search).get("lang") || "en";
  const req = new XMLHttpRequest();
  req.open("GET", `/dist/_locales/${lang}/messages.json`, false);
  req.send();
  const messages = JSON.parse(req.responseText);

  const icon = (color, letter) =>
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="3" fill="${color}"/>` +
        `<text x="8" y="12" font-family="Arial" font-size="10" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`,
    );
  const sample = {
    en: [
      { title: "Flight search - compare fares", url: "https://flights.example.com/search", c: "#0ea5e9", l: "F" },
      { title: "Quarterly report - Docs", url: "https://docs.example.org/report", c: "#16a34a", l: "D" },
      { title: "Order history", url: "https://shop.example.net/orders", c: "#f97316", l: "S" },
    ],
    ko: [
      { title: "항공권 검색 - 요금 비교", url: "https://flights.example.com/search", c: "#0ea5e9", l: "F" },
      { title: "분기 보고서 - 문서", url: "https://docs.example.org/report", c: "#16a34a", l: "D" },
      { title: "주문 내역", url: "https://shop.example.net/orders", c: "#f97316", l: "S" },
    ],
  }[lang] || [];
  const tabs = sample.map((s, i) => ({ id: 101 + i, windowId: 1, title: s.title, url: s.url, favIconUrl: icon(s.c, s.l) }));

  window.chrome = {
    i18n: {
      getMessage: (key) => messages[key]?.message ?? "",
      getUILanguage: () => lang,
    },
    storage: {
      session: {
        get: async () => ({ status: "connected", statusDetail: {}, ownedTabs: [101, 102], attachedTabs: [101, 103] }),
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => tabs.find((t) => t.id === id) ?? Promise.reject(new Error("no tab")),
      update: async () => {},
      create: async () => {},
    },
    windows: { update: async () => {} },
  };
})();
