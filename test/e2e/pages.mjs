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
  ["/early-alert", `<!doctype html><meta charset="utf-8"><title>Early alert</title><script>alert("early-alert"); window.__answer = "closed";</script>`],
  ["/secret-alert", `<!doctype html><meta charset="utf-8"><title>Secret alert</title><script>alert("user-secret");</script>`],
  ["/busy", `<!doctype html><meta charset="utf-8"><title>Busy</title><script>for (const end = Date.now() + 3000; Date.now() < end;);</script>`],
  ["/early-confirm", `<!doctype html><meta charset="utf-8"><title>Early confirm</title><script>window.__answer = confirm("early-confirm") ? "yes" : "no";</script>`],
  ["/mark", html("Marker", `
    <style>body{margin:0}main{height:100vh;background:#60c060;display:grid;place-items:center}</style>
    <main><button>Target</button></main>`)],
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
  ["/values", html("Lair Values", `
    <input id="time" type="time" aria-label="Time">
    <input id="date" type="date" aria-label="Date">
    <input id="local" type="datetime-local" aria-label="Local">
    <input id="color" type="color" aria-label="Color">
    <input id="range" type="range" min="0" max="10" aria-label="Range">
    <input id="stubborn" type="time" aria-label="Stubborn">
    <input id="locked" type="time" aria-label="Locked" value="03:00" readonly>
    <fieldset disabled><input id="off" aria-label="Off" value="keep"></fieldset>
    <input id="text" aria-label="Text">
    <script>
      window.__valueEvents = [];
      for (const el of document.querySelectorAll('input')) {
        for (const type of ['input', 'change']) el.addEventListener(type, (event) => window.__valueEvents.push(el.id + ':' + type + ':' + event.bubbles));
      }
      // A page that puts its own value back on change: page.type must report the value it did not keep.
      document.querySelector('#stubborn').addEventListener('change', (event) => { event.target.value = '01:00'; });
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
  // A page-filling colour with a blue corner box: a frame painted while a screenshot shrinks the page (clip.scale < 1)
  // shows the corner in another colour. The ticker keeps screencast frames coming.
  ["/solid", html("Lair Solid", `
    <style>html,body{margin:0;height:100%;background:rgb(200,0,0);overflow:hidden}
      #corner{position:fixed;right:0;bottom:0;width:60px;height:60px;background:rgb(0,0,220)}
      #tick{position:fixed;left:8px;top:8px;width:20px;height:20px;background:rgb(0,200,0)}</style>
    <div id="corner"></div><div id="tick"></div>
    <script>
      let n = 0;
      if (!location.search.includes('still')) (function step() {
        document.querySelector('#tick').style.opacity = String(0.4 + (n++ % 30) / 50);
        requestAnimationFrame(step);
      })();
      // What the page itself sees while a screenshot runs: a viewport emulation shows up as a resize or a scale change.
      window.__seen = [];
      const look = () => [innerWidth, innerHeight, devicePixelRatio, visualViewport.scale, visualViewport.width].join('/');
      let last = look();
      addEventListener('resize', () => window.__seen.push('resize ' + look()));
      (function watch() { const now = look(); if (now !== last) { window.__seen.push(now); last = now; } requestAnimationFrame(watch); })();
      window.__corners = async (list) => {
        const out = [];
        for (const data of list) {
          const image = new Image();
          image.src = 'data:image/jpeg;base64,' + data;
          await image.decode();
          const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          const [r, g, b] = context.getImageData(image.naturalWidth - 6, image.naturalHeight - 6, 1, 1).data;
          out.push(b > 150 && r < 80 ? 'corner' : r + ',' + g + ',' + b);
        }
        return out;
      };
    </script>`)],
  // Full-page shot: bands of 100 CSS px, each coloured by its number, and a blue box at the right end of ?wide=N pages.
  ["/tall", html("Lair Tall", `
    <style>html,body{margin:0}.band{height:100px}#far{position:absolute;top:0;width:100px;height:100px;background:rgb(0,0,255)}</style>
    <script>
      const query = new URLSearchParams(location.search);
      const colour = (i) => [(i % 20) * 12 + 10, Math.floor(i / 20) * 12 + 10, 128];
      for (let i = 0; i < Number(query.get('h') || 12000) / 100; i++) {
        const band = document.body.appendChild(document.createElement('div'));
        band.className = 'band';
        band.style.background = 'rgb(' + colour(i) + ')';
      }
      if (query.has('wide')) {
        const far = document.body.appendChild(document.createElement('div'));
        far.id = 'far';
        far.style.left = Number(query.get('wide')) - 100 + 'px';
      }
      // Bands that are not where they belong in a full-page picture of this page (repeated, missing, or misplaced).
      window.__tall = async (data, format) => {
        const image = await createImageBitmap(await (await fetch('data:image/' + format + ';base64,' + data)).blob());
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        const { scrollWidth, scrollHeight } = document.documentElement;
        const scale = image.height / scrollHeight;
        const bad = [];
        const bands = document.querySelectorAll('.band').length;
        const column = document.querySelector('.band').getBoundingClientRect().width / 2; // a wide page's bands end early
        for (let i = 0; i < bands; i++) {
          const got = context.getImageData(Math.floor(column * scale), Math.floor((i * 100 + 50) * scale), 1, 1).data;
          if (colour(i).some((value, k) => Math.abs(value - got[k]) > 5)) bad.push([i, got[0], got[1], got[2]]);
        }
        const far = query.has('wide')
          ? [...context.getImageData(Math.floor((Number(query.get('wide')) - 50) * scale), Math.floor(50 * scale), 1, 1).data] : null;
        return { width: image.width, height: image.height, page: [scrollWidth, scrollHeight], bad: bad.slice(0, 3), bands, far };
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
    if (path === "/late-secret") {
      setTimeout(() => response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(pages.get("/secret-alert")), 1800);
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
