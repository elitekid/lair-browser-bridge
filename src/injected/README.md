Functions run inside the page with CDP Runtime.evaluate. They are sent as source text (fn.toString()), so they must be
self-contained: no imports, no outer variables. Pass limits from src/protocol.ts in as arguments.
