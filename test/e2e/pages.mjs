import { createServer } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { listen } from "./lib.mjs";

// A plain RGB png, wider than the 1568px share limit (PROTOCOL 2.9), so a share must scale it.
function png(width, height) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3, 0x60);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const wide = png(2000, 1000);

function html(title, body) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>${title}</title>
<body>${body}</body></html>`;
}

const pages = new Map([
  ["/anim", html("Lair Anim", `
    <style>html,body{margin:0;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style>
    <canvas id="animation"></canvas>
    <script>
      const canvas = document.querySelector('canvas');
      const ctx = canvas.getContext('2d');
      let frame = 0;
      function draw() {
        if (canvas.width !== innerWidth || canvas.height !== innerHeight) {
          canvas.width = innerWidth;
          canvas.height = innerHeight;
        }
        frame++;
        ctx.fillStyle = 'hsl(' + (frame % 360) + ', 65%, 24%)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'white';
        ctx.font = 'bold 80px sans-serif';
        ctx.fillText('Frame ' + frame, 40, 120);
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    </script>`)],
  ["/form", html("Lair Form", `
    <input id="name" placeholder="Your name">
    <button id="go" type="button">Go</button>
    <p id="out"></p>
    <a href="/anim">anim link</a>
    <script>
      const input = document.querySelector('#name');
      input.addEventListener('keydown', (event) => { window.__lastKey = event.key; });
      document.querySelector('#go').addEventListener('click', () => {
        document.querySelector('#out').textContent = 'clicked:' + input.value;
      });
    </script>`)],
  ["/login", html("Sign in", `
    <form>
      <label>Username <input name="username" autocomplete="username"></label>
      <label>Password <input name="password" type="password" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>`)],
  ["/fill", html("Lair Fill", `
    <input id="plain" aria-label="Plain" value="old value">
    <textarea id="area" aria-label="Area">old text</textarea>
    <div id="editable" aria-label="Editable" contenteditable="true" role="textbox">old rich</div>
    <input id="tracked" aria-label="Tracked" value="old tracked">
    <input id="file" aria-label="Attach" type="file" multiple>
    <input id="single" aria-label="Single" type="file">
    <label class="picker">Pick <input id="hidden" aria-label="Hidden attach" type="file" style="display:none"></label>
    <div id="card" draggable="true">Card</div>
    <ul><li id="item" draggable="TRUE" value="7">Item</li></ul>
    <select id="one" aria-label="One">
      <option value="">Choose</option><option value="a">Apple</option><option value="b" disabled>Banana</option>
      <option value="c">  Cherry
        pie </option><option value="kr" label="Korea">KR</option>
    </select>
    <select id="many" aria-label="Many" multiple>
      <option value="a" selected>Apple</option><option value="b">Banana</option>
      <optgroup label="Off" disabled><option value="c">Cherry</option></optgroup><option value="d">Date</option>
    </select>
    <select id="off" aria-label="Off" disabled><option value="a">Apple</option></select>
    <script>
      window.__selectEvents = [];
      for (const id of ['one', 'many']) {
        for (const type of ['input', 'change']) {
          document.querySelector('#' + id).addEventListener(type, (event) => window.__selectEvents.push(id + ':' + type + ':' + event.bubbles));
        }
      }
      window.__hiddenFiles = [];
      document.querySelector('#hidden').addEventListener('change', (event) => window.__hiddenFiles.push(Array.from(event.target.files, f => f.name).join(',')));
      // Model of React's input value tracker: a value set on the element itself is recorded, and an input
      // event counts as a change only when the DOM value differs from the recorded one.
      const tracked = document.querySelector('#tracked');
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      let recorded = tracked.value;
      Object.defineProperty(tracked, 'value', {
        configurable: true,
        get() { return native.get.call(this); },
        set(v) { recorded = String(v); native.set.call(this, v); },
      });
      window.__changes = [];
      tracked.addEventListener('input', () => {
        const now = native.get.call(tracked);
        if (now !== recorded) { recorded = now; window.__changes.push(now); }
      });
      window.__fileEvents = [];
      const file = document.querySelector('#file');
      for (const type of ['input', 'change']) {
        file.addEventListener(type, () => window.__fileEvents.push(type + ':' + Array.from(file.files, f => f.name + '/' + f.size).join(',')));
      }
    </script>`)],
  ["/expect", html("Lair Expect", `
    <input id="user" aria-label="User" autocomplete="username">
    <input id="swap" aria-label="Swap" type="email" autocomplete="email">
    <input id="steal" aria-label="Steal">
    <input id="other" aria-label="Other">
    <div id="note" contenteditable="true" role="textbox" aria-label="Note"></div>
    <select id="pick" aria-label="Pick" autocomplete="country">
      <option value="">Choose</option><option value="kr">Korea</option><option value="us">USA</option>
    </select>
    <script>
      // A page that changes the field once it gets focus (type) or moves focus away: the second check must catch both.
      document.querySelector('#swap').addEventListener('focus', (event) => event.target.setAttribute('type', 'password'));
      document.querySelector('#steal').addEventListener('focus', () => document.querySelector('#other').focus());
      window.__selectEvents = [];
      const pick = document.querySelector('#pick');
      pick.addEventListener('change', () => window.__selectEvents.push(pick.value));
      // __replace swaps the select for a clone (same data-lair-ref) while the pointer walks to it.
      addEventListener('mousemove', () => {
        if (window.__armed) pick.setAttribute('autocomplete', 'off');
        if (window.__replace) { window.__replace = false; pick.replaceWith(pick.cloneNode(true)); }
      });
    </script>`)],
  ["/share", html("Lair Share", `
    <h1>Top</h1>
    <h2>Section Two</h2>
    <div id="pick">
      <p>Some <strong>bold</strong> text and <a href="/anim">a link</a>.</p>
      <ul><li>one</li><li>two</li></ul>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
      <input id="secret" type="password" value="hunter2-secret">
      <input id="typed" value="typed-secret">
      <script>window.__hidden = "script-text";</script>
      <pre><code>let x = 1;</code></pre>
    </div>
    <img id="wide" src="/wide.png" alt="Wide test" width="200" height="100">
    <a id="download" href="/file.txt" download="lair-e2e.txt">download</a>
    <script>
      window.__select = () => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('#pick'));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      };
    </script>`)],
  ["/missing", html("Missing", "<p>Page not found.</p>")],
]);

export async function startPages() {
  const server = createServer((request, response) => {
    const path = request.url.split("?")[0];
    if (path === "/redirect") {
      response.writeHead(302, { Location: "/form", "Cache-Control": "no-store" }).end();
      return;
    }
    if (path === "/wide.png") {
      response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=600" }).end(wide);
      return;
    }
    if (path === "/file.txt") {
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": "attachment; filename=lair-e2e.txt" }).end("e2e");
      return;
    }
    const body = pages.get(path) ?? pages.get("/missing");
    const status = path !== "/missing" && pages.has(path) ? 200 : 404;
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    }).end(body);
  });
  await listen(server, { host: "127.0.0.1", port: 0 });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
