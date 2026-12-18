import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { jpegSize, listen, openCdp, poll, ProtocolPeer } from "./lib.mjs";
import { startPages } from "./pages.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hostScript = fileURLToPath(new URL("./fake-host.mjs", import.meta.url));
const manifestName = "com.lair.browser_bridge";
const usage = "node test/e2e/run.mjs [--chrome <path>] [--headless] [--measure] [--scale <device scale factor>] [--host-key <Windows registry vendor key>] [--out <file.json>] [--keep-open]";
const chromeHint = "Chrome for Testing 또는 Chromium 경로를 --chrome 또는 CHROME_PATH로 지정해. 설치 예시: npx @puppeteer/browsers install chrome@stable";

function extensionId() {
  const { key } = JSON.parse(readFileSync(join(root, "static/manifest.json"), "utf8"));
  assert.ok(key, "static/manifest.json에 key가 필요해");
  return createHash("sha256").update(Buffer.from(key, "base64")).digest("hex")
    .slice(0, 32).replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
}

function shellQuote(path) {
  return '"' + path.replace(/["\\$`]/g, "\\$&") + '"';
}

function globalHostPath(chromePath) {
  const chromium = /chromium/i.test(chromePath);
  const profileRoot = process.platform === "darwin"
    ? join(homedir(), "Library/Application Support", chromium ? "Chromium" : "Google/Chrome for Testing")
    : join(isAbsolute(process.env.XDG_CONFIG_HOME ?? "") ? process.env.XDG_CONFIG_HOME
      : join(homedir(), ".config"), chromium ? "chromium" : "google-chrome-for-testing");
  return join(profileRoot, "NativeMessagingHosts", `${manifestName}.json`);
}

// Windows reads native hosts only from the registry: HKCU\Software\<vendor>\NativeMessagingHosts\<name>.
// Chrome for Testing reads the Google\Chrome key (measured 2026-12-10, CfT 159 win64).
// Brave reads Google\Chrome and Chromium, not BraveSoftware\Brave-Browser (measured 2026-12-10, Brave 1.100.62 win64).
function registryVendor(chromePath, override) {
  if (override) return override;
  if (/msedge/i.test(chromePath)) return "Microsoft\\Edge";
  if (/brave/i.test(chromePath)) return "Chromium";
  if (/chromium/i.test(chromePath)) return "Chromium";
  return "Google\\Chrome";
}

function reg(args) {
  return execFileSync("reg", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

// Never replace a registration the user (or a real Lair) already has; the test only adds and removes its own key.
function registerWindowsHost(vendor, manifestPath) {
  const key = `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${manifestName}`;
  let exists = true;
  try {
    reg(["query", key]);
  } catch {
    exists = false;
  }
  if (exists) throw new Error(`${key} 가 이미 있어 건드리지 않음`);
  reg(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
  return key;
}

function unregisterWindowsHost(key) {
  reg(["delete", key, "/f"]);
}

function registerHost(temp, id, socket, secret) {
  const profile = join(temp, "profile");
  const config = join(temp, "bridge.json");
  const windows = process.platform === "win32";
  const wrapper = join(temp, windows ? "host.bat" : "host.sh");
  writeFileSync(config, JSON.stringify({ socket, secret }), { mode: 0o600 });
  if (windows) {
    const argv = [process.execPath, hostScript, config].map((part) => `"${part}"`).join(" ");
    writeFileSync(wrapper, `@echo off\r\n${argv} %*\r\n`);
  } else {
    const argv = [process.execPath, hostScript, config].map(shellQuote).join(" ");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${argv}\n`);
    chmodSync(wrapper, 0o755);
  }
  const manifest = JSON.stringify({
    name: manifestName,
    description: "Lair Browser Bridge E2E",
    path: wrapper,
    type: "stdio",
    allowed_origins: [`chrome-extension://${id}/`],
  });
  const manifestPath = join(profile, "NativeMessagingHosts", `${manifestName}.json`);
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, manifest);
  return { profile, manifest, manifestPath };
}

function startChild(path, args, stdio) {
  const child = spawn(path, args, { cwd: root, stdio });
  const state = { child, finished: false };
  state.done = new Promise((resolveDone) => {
    child.once("exit", (code, signal) => {
      Object.assign(state, { finished: true, code, signal });
      resolveDone();
    });
    child.on("error", (error) => {
      state.error = error;
      if (!child.pid) {
        state.finished = true;
        resolveDone();
      }
    });
  });
  return state;
}

async function stopChild(state) {
  if (!state || state.finished) return;
  state.child.kill("SIGTERM");
  await Promise.race([state.done, sleep(5000, undefined, { ref: false })]);
  if (!state.finished) {
    state.child.kill("SIGKILL");
    await Promise.race([state.done, sleep(500, undefined, { ref: false })]);
  }
}

function readDevToolsUrl(profile) {
  const portFile = join(profile, "DevToolsActivePort");
  if (!existsSync(portFile)) return undefined;
  const [port, path] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
  if (/^\d+$/.test(port) && path?.startsWith("/devtools/browser/")) {
    return `ws://127.0.0.1:${port}${path}`;
  }
}

function formElements(read) {
  const input = read.elements.find(({ role, name }) => role === "textbox" && name === "Your name");
  const button = read.elements.find(({ role, name }) => role === "button" && name === "Go");
  assert.ok(input?.ref, 'textbox "Your name"과 ref 필요');
  assert.ok(button?.ref, 'button "Go"와 ref 필요');
  return { input, button };
}

// Retain frame metadata and ACK IDs. The JPEG payload stays out of the history.
class Screencast {
  frames = [];
  statuses = [];
  stalls = [];
  earlyFrames = [];
  held = new Set();
  pendingAcks = new Map();

  constructor(peer, tabId, ackDelay) {
    Object.assign(this, { peer, tabId, ackDelay });
    this.listeners = {
      "screencast.frame": (params) => {
        if (params.tabId !== tabId) return;
        const { streamId, frameId, source, meta } = params;
        const frame = { streamId, frameId, source, width: meta?.deviceWidth, time: performance.now() };
        if (this.keepSize) Object.assign(frame, { meta, jpeg: jpegSize(params.data) });
        if (this.id === undefined) this.earlyFrames.push(frame);
        else this.receive(frame);
      },
      "screencast.status": ({ streamId }) => this.statuses.push({ streamId, time: performance.now() }),
      "screencast.stalled": (params) => this.stalls.push({
        streamId: params.streamId, reason: params.reason, time: performance.now(),
      }),
    };
    for (const [method, listener] of Object.entries(this.listeners)) peer.on(method, listener);
  }

  async start(signal, params = {}) {
    const result = await this.peer.request("screencast.start", { tabId: this.tabId, ...params }, 5000, signal);
    assert.ok(typeof result.streamId === "string" && result.streamId, "streamId 필요");
    this.id = result.streamId;
    for (const frame of this.earlyFrames) this.receive(frame);
    this.earlyFrames.length = 0;
  }

  ack(frameId) {
    if (!this.peer.socket.destroyed && this.peer.socket.writable) {
      this.peer.sendEvt("screencast.ack", { streamId: this.id, frameId });
    }
  }

  receive(frame) {
    if (frame.streamId !== this.id) return;
    this.frames.push(frame);
    if (this.ackDelay === null) this.held.add(frame.frameId);
    else if (this.ackDelay === 0) this.ack(frame.frameId);
    else {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(frame.frameId);
        this.ack(frame.frameId);
      }, this.ackDelay);
      this.pendingAcks.set(frame.frameId, timer);
    }
  }

  pauseAcks() {
    this.ackDelay = null;
    for (const [frameId, timer] of this.pendingAcks) {
      clearTimeout(timer);
      this.held.add(frameId);
    }
    this.pendingAcks.clear();
  }

  resumeAcks(delay) {
    this.ackDelay = delay;
    for (const frameId of this.held) this.ack(frameId);
    this.held.clear();
  }

  async stop() {
    for (const [method, listener] of Object.entries(this.listeners)) this.peer.off(method, listener);
    this.pauseAcks();
    this.held.clear();
    if (this.id) await this.peer.request("screencast.stop", { streamId: this.id }, 1000);
  }
}

async function stopStream(context) {
  if (!context.stream) return;
  await context.stream.stop();
  context.stream = undefined;
}

function errorDetail(error) {
  const detail = error?.code && error.code !== "ERR_ASSERTION"
    ? `${error.code} ${error.message}` : error?.message ?? String(error);
  return detail.replace(/\s*\n\s*/g, " ");
}

async function runChecks(context, check) {
  const { peer, hello, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const updated = [];
  const removed = [];
  const onUpdated = ({ tab }) => updated.push(tab?.tabId);
  const onRemoved = ({ tabId }) => removed.push(tabId);
  peer.on("tabs.updated", onUpdated);
  peer.on("tabs.removed", onRemoved);

  let elements;
  const tab = () => {
    assert.ok(Number.isInteger(context.tabId), "테스트 탭 ID 필요");
    return { tabId: context.tabId };
  };
  const navigate = (path) => request("page.navigate", {
    ...tab(), url: origin + path, waitUntil: "load",
  }, 8000);
  const evaluate = async (expression) => (await request("page.evaluate", { ...tab(), expression })).value;
  const inputValue = "document.querySelector('#name').value";
  const outputText = "document.querySelector('#out').textContent";
  const form = () => {
    assert.ok(elements, "page.read의 폼 요소 필요");
    return elements;
  };
  const wait = (read, detail) => poll(read, 2500, signal, detail);
  const clickBox = ({ box }) => {
    assert.ok(box?.w > 0 && box.h > 0, "유효한 요소 좌표 필요");
    const point = {
      ...tab(), x: box.x + box.w / 2, y: box.y + box.h / 2, button: "left", clickCount: 1,
    };
    peer.sendEvt("input.mouse", { ...point, kind: "down" });
    peer.sendEvt("input.mouse", { ...point, kind: "up" });
  };

  try {
    await check("01 hello", () => {
      assert.equal(hello?.protocol, 1);
      assert.equal(hello.fileAccess, true, "압축 안 한 개발판은 파일 URL 접근이 켜져 있어야 함");
      assert.ok(hello.capabilities?.includes("screencast") && ["document", "activate", "ended", "upload", "select", "fields", "field"].every(c => hello.capabilities.includes(c)), "capability 필요");
      assert.ok(["mac", "win", "linux"].includes(hello.platform), "잘못된 platform");
      const { instanceId, sessionId } = hello.browser ?? {};
      assert.ok(typeof instanceId === "string" && instanceId, "hello.browser.instanceId 는 빈 문자열이 아닌 string 이어야 함");
      assert.ok(typeof sessionId === "string" && sessionId, "hello.browser.sessionId 는 빈 문자열이 아닌 string 이어야 함");
      const { name, version, engineVersion } = hello.browser;
      assert.ok([name, version, engineVersion].every(v => typeof v === "string" && v), "hello.browser.name/version/engineVersion 필요");
      return `protocol 1 / ${hello.platform} / ${name} ${version} (engine ${engineVersion})`;
    });

    await check("02 window.ensure / tabs.list", async () => {
      const { windowId } = await request("window.ensure");
      assert.ok(Number.isInteger(windowId), "windowId 필요");
      context.windowId = windowId;
      const { tabs } = await request("tabs.list");
      assert.ok(Array.isArray(tabs), "tabs 배열 필요");
      return `windowId=${windowId}, tabs=${tabs.length}`;
    });

    await check("03 tabs.open / tabs.updated", async () => {
      const mark = updated.length;
      const { tab: opened } = await request("tabs.open", { url: origin + "/form", background: false });
      assert.ok(Number.isInteger(opened.tabId), "tabId 필요");
      context.tabId = opened.tabId;
      assert.equal(opened.lairOwned, true);
      await wait(() => updated.indexOf(opened.tabId, mark) !== -1, "tabs.updated 이벤트 미수신");
      return `tabId=${opened.tabId}, lairOwned=true`;
    });

    await check("04 page.navigate redirect", async () => {
      const result = await navigate("/redirect");
      assert.ok(result.url?.endsWith("/form"), "최종 URL에 /form 필요");
      assert.equal(result.status, 200);
      return "/redirect → /form (200)";
    });

    await check("05 page.read", async () => {
      const read = await request("page.read", tab());
      elements = formElements(read);
      assert.equal(read.signals?.hasPasswordField, false);
      assert.ok(read.signals.redirectChain?.some((url) => url.endsWith("/redirect")), "redirectChain에 /redirect 필요");
      return "textbox 및 button ref, redirectChain 확인";
    });

    await check("06 page.type", async () => {
      await request("page.type", { ...tab(), ref: form().input.ref, text: "Lair" });
      assert.equal(await evaluate(inputValue), "Lair");
      return "입력값 확인";
    });

    await check("07 page.press", async () => {
      await request("page.press", { ...tab(), key: "a" });
      assert.equal(await evaluate("window.__lastKey"), "a");
      await request("page.press", { ...tab(), key: "Enter" });
      return "a, Enter";
    });

    await check("08 page.click", async () => {
      await request("page.click", { ...tab(), ref: form().button.ref });
      assert.ok((await evaluate(outputText))?.startsWith("clicked:Lair"), "Go 클릭 결과 불일치");
      return "Go 클릭 결과 확인";
    });

    await check("09 page.screenshot", async () => {
      const image = await request("page.screenshot", { ...tab(), format: "jpeg" });
      const bytes = Buffer.from(image.data, "base64");
      assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8 && image.width > 0, "유효한 JPEG와 양수 width 필요");
      return `JPEG, width=${image.width}`;
    });

    await check("10 page.signals login", async () => {
      await navigate("/login");
      const signals = await request("page.signals", tab());
      assert.equal(signals.hasPasswordField, true);
      assert.equal(signals.status, 200);
      assert.equal(signals.title, "Sign in");
      return "Sign in (200), 비밀번호 필드 있음";
    });

    await check("11 page.navigate 404", async () => {
      const result = await navigate("/missing");
      if (result.status !== 404) assert.equal((await request("page.signals", tab())).status, 404);
      return "/missing (404)";
    });

    await check("12 page.evaluate", async () => {
      assert.equal(await evaluate("1+2"), 3);
      return "1+2 = 3";
    });

    await check("13 screencast.start / frame / status", async () => {
      await navigate("/anim");
      const stream = new Screencast(peer, tab().tabId, 20);
      context.stream = stream;
      const started = performance.now();
      await stream.start(signal);
      const frameDeadline = performance.now() + 3000;
      await sleep(3000, undefined, { signal });
      const frames = stream.frames.filter((frame) => frame.time < frameDeadline);
      assert.ok(frames.length >= 5, `3초 동안 프레임 ${frames.length}개 수신, 최소 5개 필요`);
      assert.ok(frames.every((frame) => frame.source === "screencast" && frame.width > 0),
        "source=screencast 및 양수 deviceWidth 필요");
      const statusDeadline = started + 6000;
      await poll(() => stream.statuses.some(({ streamId, time }) => streamId === stream.id && time <= statusDeadline),
        Math.max(0, statusDeadline - performance.now()), signal, "6초 이내 screencast.status 미수신");
      return `프레임 ${frames.length}개, status 수신`;
    });

    await check("14 screencast flow control", async () => {
      const stream = context.stream;
      assert.ok(stream?.id, "실행 중인 스트림 필요");
      stream.pauseAcks();
      const mark = stream.frames.length;
      let frameCount;
      try {
        await sleep(2000, undefined, { signal });
        frameCount = stream.frames.length - mark;
      } finally {
        stream.resumeAcks(20);
      }
      const resumedAt = stream.frames.length;
      await wait(() => stream.frames.length > resumedAt, "ACK 재개 후 프레임 미수신");
      assert.ok(frameCount <= 3, `ACK 중단 중 프레임 ${frameCount}개 수신, 최대 3개 허용`);
      return `ACK 중단 중 ${frameCount}개, 재개 후 프레임 수신`;
    });

    await check("15 input.mouse / input.text", async () => {
      await navigate("/form");
      const { input, button } = formElements(await request("page.read", tab()));
      clickBox(input);
      await wait(() => evaluate("document.activeElement?.id === 'name'"), "입력란에 초점이 가지 않음");
      peer.sendEvt("input.text", { ...tab(), text: "한글" });
      await wait(async () => (await evaluate(inputValue)).includes("한글"), "한글 입력 미반영");
      clickBox(button);
      await wait(async () => (await evaluate(outputText)).startsWith("clicked:"), "Go 클릭 미반영");
      return "클릭 및 한글 입력 확인";
    });

    await check("15b input.failed", async () => {
      const stream = context.stream;
      assert.ok(stream?.id, "실행 중인 스트림 필요");
      const failures = [];
      const onFailed = (params) => failures.push(params);
      peer.on("input.failed", onFailed);
      try {
        // An open alert makes the debugger refuse input (dialog_open): each event names the tab and its stream, and the
        // input queued behind a failure is dropped, so a burst of 4 gives at most 4 events (usually 1).
        try {
          await evaluate("setTimeout(() => alert('e2e-input'), 50); 1");
          await wait(async () => (await request("tabs.list")).tabs.find((t) => t.tabId === context.tabId)?.dialog, "alert 미표시");
          for (const x of [10, 20, 30]) peer.sendEvt("input.mouse", { ...tab(), kind: "move", x, y: 10 });
          peer.sendEvt("input.text", { ...tab(), text: "x" });
          await wait(() => failures.length > 0, "input.failed 미수신");
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.ok(failures.length <= 4 && failures.every((f) => f.tabId === context.tabId && f.streamId === stream.id),
            `input.failed ${JSON.stringify(failures)}`);
        } finally {
          await request("page.dialog", { ...tab(), accept: true }).catch(() => {});
        }
        // Input after the failure is tried again, and success sends nothing.
        const count = failures.length;
        await evaluate("document.querySelector('#name').value = ''; document.querySelector('#name').focus(); 1");
        peer.sendEvt("input.text", { ...tab(), text: "again" });
        await wait(async () => (await evaluate(inputValue)).includes("again"), "실패 뒤 입력이 다시 들어가지 않음");
        assert.equal(failures.length, count, "성공한 입력에 input.failed 가 옴");
        return `대화상자 중 입력 4개에 input.failed ${count}개, 닫은 뒤 입력 반영`;
      } finally {
        peer.off("input.failed", onFailed);
      }
    });

    await check("16 tab.detach / page.read", async () => {
      try {
        await stopStream(context);
      } finally {
        await request("tab.detach", tab());
        const read = await request("page.read", tab());
        assert.ok(read.url, "재연결 후 page.read URL 필요");
      }
      return "page.read 성공";
    });

    await check("17 tabs.close / tabs.removed", async () => {
      const { tab: opened } = await request("tabs.open", { url: origin + "/form", background: true });
      assert.ok(Number.isInteger(opened.tabId) && opened.tabId !== context.tabId, "별도 탭 ID 필요");
      const mark = removed.length;
      await request("tabs.close", { tabId: opened.tabId });
      await wait(() => removed.indexOf(opened.tabId, mark) !== -1, "tabs.removed 이벤트 미수신");
      return `tabId=${opened.tabId}`;
    });

    await check("18 protocol errors", async () => {
      const restricted = async () => {
        const { tab: opened } = await request("tabs.open", { url: "chrome://version", background: true });
        await assert.rejects(request("tab.attach", { tabId: opened.tabId }), { code: "attach_failed" });
      };
      const cases = await Promise.allSettled([
        assert.rejects(request("page.read", { tabId: 999999 }), { code: "no_tab" }),
        assert.rejects(request("nope.x"), { code: "unknown_method" }),
        restricted(),
      ]);
      const errors = cases.filter(({ status }) => status === "rejected").map(({ reason }) => errorDetail(reason));
      assert.ok(errors.length === 0, errors.join(" / "));
      return "no_tab, unknown_method, attach_failed";
    });

    await check("19 agent.pointer / Overlay", () => pointerCheck(context, tab().tabId));
    await check("20 frame size vs meta", () => frameSizeCheck(context, tab().tabId));
    await check("21 screenshot fallback / stalled", () => stallCheck(context, tab().tabId));
    await check("22 tabs.activate / tabs.activated", () => activateCheck(context, tab().tabId));
    await check("23 documentId / expect", () => documentCheck(context, tab().tabId));
    await check("24 screencast.ended", () => endedCheck(context, tab().tabId));
    await check("25 tabs.activate races", () => raceCheck(context, tab().tabId));
    await check("26 page.type clear / page.upload", () => fillUploadCheck(context, tab().tabId));
    await check("27 page.read fields / page.select", () => fieldsSelectCheck(context, tab().tabId));
    await check("28 expectField", () => expectFieldCheck(context, tab().tabId));
    await check("29 conversation / opener / dialog / console / downloads", () => conversationCheck(context));
    await check("30 share", () => shareCheck(context));
    // Last: it swaps context.peer for the reloaded extension's connection.
    await check("31 extension reload keeps Lair tabs", () => reloadCheck(context, tab().tabId));
  } finally {
    peer.off("tabs.updated", onUpdated);
    peer.off("tabs.removed", onRemoved);
  }
}

// PROTOCOL 2.4 conversation of a tab, opener inheritance, handed-over tab, dialogs, console and downloads.
async function conversationCheck(context) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const listed = async (tabId, params = {}) => (await request("tabs.list", params)).tabs.find((t) => t.tabId === tabId);
  const opened = [];
  const dialogs = [];
  const onDialog = (params) => dialogs.push(params);
  peer.on("page.dialogOpening", onDialog);
  try {
    const { tab } = await request("tabs.open", { url: origin + "/share", background: true, conversation: "conv-a" });
    opened.push(tab.tabId);
    assert.equal(tab.conversation, "conv-a", "tabs.open conversation 이 TabInfo 에 없음");
    const tabId = tab.tabId;

    // A tab the page opens joins the same conversation; a tab opened by hand (no web address) does not.
    const before = new Set((await request("tabs.list")).tabs.map((t) => t.tabId));
    await request("page.evaluate", { tabId, expression: "window.open('/form', '_blank'); 1" });
    const child = await poll(async () => (await request("tabs.list")).tabs
      .find((t) => !before.has(t.tabId) && t.url.includes("/form")), 5000, signal, "window.open 으로 연 탭이 목록에 없음");
    opened.push(child.tabId);
    const inherited = await poll(async () => {
      const t = await listed(child.tabId);
      return t?.conversation === "conv-a" && t.lairOwned ? t : null;
    }, 3000, signal, "window.open 으로 연 탭이 대화를 물려받지 않음").catch(async (error) => {
      const { cdp, close } = await browserCdp(context);
      let opener;
      try {
        const worker = (await cdp.call("Target.getTargets")).targetInfos
          .find((info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId()}/`));
        const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
        opener = (await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
          expression: `Promise.all([chrome.tabs.get(${child.tabId}), chrome.storage.session.get()]).then(([t, s]) => JSON.stringify({ opener: t.openerTabId, s }))` }, sessionId)).result?.value;
      } finally { close(); }
      throw new Error(`${error.message}: parent ${tabId} ${opener}`);
    });
    assert.equal(inherited.openerTabId, tabId, "window.open 으로 연 탭의 openerTabId 가 부모가 아님");
    // A link with target=_blank creates its tab with no address yet: it must still join before the match window ends.
    const known = new Set((await request("tabs.list")).tabs.map((t) => t.tabId));
    await request("page.evaluate", { tabId, expression:
      "const a = Object.assign(document.createElement('a'), { href: '/form?blank', target: '_blank' }); document.body.append(a); a.click(); a.remove(); 1" });
    const blank = await poll(async () => (await request("tabs.list")).tabs.find((t) => !known.has(t.tabId)), 5000, signal, "_blank 링크로 연 탭이 목록에 없음");
    const seenAt = performance.now();
    opened.push(blank.tabId);
    await poll(async () => {
      const t = await listed(blank.tabId);
      return t?.conversation === "conv-a" && t.lairOwned ? t : null;
    }, 3000, signal, "_blank 링크로 연 탭이 대화를 물려받지 않음");
    const blankMs = Math.round(performance.now() - seenAt);
    assert.equal((await listed(blank.tabId)).openerTabId, tabId, "_blank 링크로 연 탭의 openerTabId 가 부모가 아님");
    assert.ok(blankMs < 600, `_blank 링크로 연 탭이 ${blankMs}ms 뒤에야 대화를 물려받음`);

    // Handing a user tab to a conversation marks it transferred; detach clears that.
    const { cdp, close } = await browserCdp(context);
    let userTab;
    try {
      const { targetId } = await cdp.call("Target.createTarget", { url: origin + "/form", background: true });
      userTab = await poll(async () => (await request("tabs.list")).tabs
        .find((t) => !before.has(t.tabId) && ![child.tabId, blank.tabId].includes(t.tabId) && t.url.includes("/form")), 5000, signal, "사용자 탭이 목록에 없음");
      opened.push(userTab.tabId);
      void targetId;
    } finally { close(); }
    assert.equal(userTab.lairOwned, false);
    assert.equal(userTab.openerTabId, undefined, "손으로 연 탭에 openerTabId 가 있음");
    await request("tab.attach", { tabId: userTab.tabId, conversation: "conv-b" });
    const handed = await listed(userTab.tabId);
    assert.ok(handed.conversation === "conv-b" && handed.transferred === true, "tab.attach conversation 뒤 transferred 가 아님");
    // A tab the handed-over tab opens is a user tab too: it comes attached, like its parent, so Lair can use it.
    const seen = new Set((await request("tabs.list")).tabs.map((t) => t.tabId));
    await request("page.evaluate", { tabId: userTab.tabId, expression: "window.open('/form?handed', '_blank'); 1" });
    const handedChild = await poll(async () => {
      const t = (await request("tabs.list")).tabs.find((t) => !seen.has(t.tabId));
      if (t && !opened.includes(t.tabId)) opened.push(t.tabId);
      return t?.conversation === "conv-b" && t.transferred === true && t.attached && !t.lairOwned ? t : null;
    }, 3000, signal, "넘긴 탭에서 연 탭이 붙은 채 대화를 물려받지 않음");
    assert.equal(handedChild.openerTabId, userTab.tabId, "넘긴 탭에서 연 탭의 openerTabId 가 부모가 아님");
    await request("page.read", { tabId: handedChild.tabId });
    await request("tab.detach", { tabId: userTab.tabId });
    const released = await listed(userTab.tabId);
    assert.ok(!released.conversation && !released.transferred, "tab.detach 뒤 넘긴 탭 표시가 남음");

    // alert: event, other commands refuse with dialog_open, page.dialog closes it.
    await request("page.evaluate", { tabId, expression: "setTimeout(() => alert('e2e-alert'), 50); 1" });
    const alert = await poll(() => dialogs.find((d) => d.tabId === tabId && d.message === "e2e-alert"), 3000, signal, "page.dialogOpening 미수신");
    assert.equal(alert.type, "alert");
    await assert.rejects(request("page.read", { tabId }), { code: "dialog_open" });
    assert.equal((await listed(tabId)).dialog?.message, "e2e-alert", "tabs.list 에 열린 대화상자가 없음");
    await request("page.dialog", { tabId, accept: true });
    // prompt: the answer reaches the page.
    await request("page.evaluate", { tabId, expression: "setTimeout(() => { window.__answer = prompt('e2e-prompt', 'x'); }, 50); 1" });
    await poll(() => dialogs.find((d) => d.tabId === tabId && d.message === "e2e-prompt"), 3000, signal, "prompt 대화상자 미수신");
    await request("page.dialog", { tabId, accept: true, text: "typed answer" });
    assert.equal((await request("page.evaluate", { tabId, expression: "window.__answer" })).value, "typed answer");

    // Console turns on with the first page.console.
    await request("page.console", { tabId });
    await request("page.evaluate", { tabId, expression: "console.log('e2e-console', 7); 1" });
    const lines = await poll(async () => {
      const { lines } = await request("page.console", { tabId });
      return lines.some((line) => line === "log: e2e-console 7") ? lines : null;
    }, 3000, signal, "page.console 에 로그 줄이 없음");

    // A download started during a turn shows in tabs.list downloadsFor.
    await request("page.evaluate", { tabId, turnId: "turn-1", expression: "document.querySelector('#download').click(); 1" });
    const download = await poll(async () => (await listed(tabId, { downloadsFor: "turn-1" }))?.downloads
      ?.find((d) => d.name === "lair-e2e.txt" && d.state === "completed"), 5000, signal, "downloadsFor 에 내려받기가 없음");
    assert.deepEqual(Object.keys(download).sort(), ["guid", "name", "state"]);
    assert.equal((await listed(tabId, { downloadsFor: "other" })).downloads?.length ?? 0, 0);
    return `물려받기 ${inherited.conversation}(_blank ${blankMs}ms), 넘긴 탭 transferred, alert·prompt, console ${lines.length}줄, 내려받기 ${download.state}`;
  } finally {
    peer.off("page.dialogOpening", onDialog);
    for (const id of opened) await request("tabs.close", { tabId: id }).catch(() => {});
  }
}

async function browserCdp(context) {
  const { url, error } = await context.devTools;
  if (error) throw error;
  const cdp = await openCdp(url, context.signal);
  return { cdp, close: () => cdp.close() };
}

// PROTOCOL 2.9: the popup page asks the service worker to share, as the menu and the shortcut do.
async function shareCheck(context) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const { tab } = await request("tabs.open", { url: origin + "/share", background: false });
  const tabId = tab.tabId;
  const { cdp, close } = await browserCdp(context);
  let popup;
  try {
    ({ targetId: popup } = await cdp.call("Target.createTarget", { url: `chrome-extension://${extensionId()}/popup.html`, background: true }));
    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: popup, flatten: true });
    await poll(async () => (await cdp.call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId))
      .result?.value === "complete", 5000, signal, "팝업 페이지가 열리지 않음");
    const share = async (ask) => {
      const mark = peer.shares.length;
      const { result } = await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
        expression: `chrome.runtime.sendMessage(${JSON.stringify({ method: "share", tabId, ...ask })})` }, sessionId);
      const answer = result?.value;
      return { answer, sent: peer.shares.slice(mark) };
    };
    // The browser's own view: Lair's attached flag does not cover a share's temporary attachment.
    const debuggerOn = async () => (await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
      expression: `chrome.debugger.getTargets().then((ts) => !!ts.find((t) => t.tabId === ${tabId})?.attached)` }, sessionId)).result?.value;

    await request("page.evaluate", { tabId, expression: "window.__select(); 1" });
    // The extension attaches only for the share, then lets go of a tab Lair does not hold.
    await request("tab.detach", { tabId });
    const selection = await share({ kind: "selection" });
    assert.deepEqual(selection.answer, { ok: true });
    const s = selection.sent[0];
    assert.ok(s && s.kind === "selection" && s.title === "Lair Share" && s.url === origin + "/share", "selection 기본값");
    for (const part of ["**bold**", `[a link](${origin}/anim)`, "- one", "| A | B |", "```\nlet x = 1;\n```"]) {
      assert.ok(s.markdown.includes(part), `markdown 에 ${JSON.stringify(part)} 없음: ${JSON.stringify(s.markdown.slice(0, 300))}`);
    }
    for (const secret of ["hunter2", "typed-secret", "script-text"]) assert.ok(!s.markdown.includes(secret), `markdown 에 ${secret} 가 들어감`);
    assert.equal(s.heading, "Section Two");
    assert.equal((await request("tabs.list")).tabs.find((t) => t.tabId === tabId)?.attached, false, "share 뒤 디버거가 남음");
    assert.equal(await debuggerOn(), false, "share 뒤 임시 디버거 연결이 남음");

    const link = (await share({ kind: "link", linkUrl: origin + "/anim" })).sent[0];
    assert.deepEqual(link.link, { url: origin + "/anim", text: "a link" });

    const image = (await share({ kind: "image", srcUrl: origin + "/wide.png" })).sent[0];
    assert.ok(image?.image, "image 없음");
    const { mime, width, height, alt, src, data } = image.image;
    assert.deepEqual({ mime, width, height, alt, src }, { mime: "image/png", width: 1568, height: 784, alt: "Wide test", src: origin + "/wide.png" });
    assert.equal(Buffer.from(data, "base64").readUInt32BE(16), 1568, "줄인 png 의 실제 폭이 다름");

    const shot = (await share({ kind: "screenshot" })).sent[0];
    assert.ok(shot?.image?.mime === "image/png" && shot.image.width > 0 && Math.max(shot.image.width, shot.image.height) <= 1568, "screenshot");

    const page = (await share({ kind: "page" })).sent[0];
    assert.deepEqual(Object.keys(page).sort(), ["kind", "tabId", "title", "url"]);

    peer.shareError = { code: "unknown_method", message: "Unknown method" };
    const old = await share({ kind: "page" });
    peer.shareError = null;
    assert.deepEqual(old.answer, { ok: false, reason: "old_lair" });
    const blank = await share({ kind: "link" });
    assert.deepEqual(blank.answer, { ok: false, reason: "empty" });
    // Two shares at once use one temporary attachment; the later one finishing first must not cut the other off.
    const both = await Promise.all([share({ kind: "screenshot" }), share({ kind: "image", srcUrl: origin + "/wide.png" })]);
    assert.deepEqual(both.map((b) => b.answer), [{ ok: true }, { ok: true }], "동시에 보낸 share 가 실패");
    assert.equal(await debuggerOn(), false, "동시 share 뒤 임시 디버거 연결이 남음");
    return `selection ${s.markdown.length}자, image ${width}x${height} ${Math.round(data.length * 0.75 / 1024)}KB, screenshot ${shot.image.width}x${shot.image.height}, old_lair·empty`;
  } finally {
    if (popup) await cdp.call("Target.closeTarget", { targetId: popup }).catch(() => {});
    close();
    await request("tabs.close", { tabId }).catch(() => {});
  }
}

// PROTOCOL 2.3 sessionId / 4: reloading the extension (as an update does) must keep the same sessionId and
// Lair's tabs (lairOwned, attached) as long as the tabs still have the same DevTools target ids.
async function reloadCheck(context, tabId) {
  const { origin, signal } = context;
  const oldPeer = context.peer;
  const request = (method, params, timeoutMs) => context.peer.request(method, params, timeoutMs, signal);
  const before = context.hello.browser.sessionId;
  // Cross-site navigation (127.0.0.1 -> localhost) swaps the renderer process; the target id must stay.
  const otherSite = origin.replace("127.0.0.1", "localhost");
  await request("page.navigate", { tabId, url: otherSite + "/form", waitUntil: "load" }, 8000);
  await request("page.evaluate", { tabId, expression: "1" });
  const find = (tabs) => tabs.find((t) => t.tabId === tabId);
  const listed = find((await request("tabs.list", {})).tabs);
  assert.ok(listed?.lairOwned && listed.attached, "다시 불러오기 전 탭이 lairOwned·attached 여야 함");

  const { url: devToolsUrl, error } = await context.devTools;
  if (error) throw error;
  const cdp = await openCdp(devToolsUrl, signal);
  let targetBefore, targetAfter;
  try {
    const pageInfo = async () => (await cdp.call("Target.getTargets")).targetInfos
      .find((info) => info.type === "page" && info.url.startsWith(otherSite + "/form"));
    const pageTarget = async () => (await pageInfo())?.targetId;
    targetBefore = await pageTarget();
    assert.ok(targetBefore, "DevTools 에서 시험 탭을 찾지 못함");
    // A --load-extension extension comes back from a reload only in developer mode; otherwise Chrome disables
    // it as unsupportedDeveloperExtension (measured on CfT 159). Users of the store build never hit this.
    const { targetId: extensionsPage } = await cdp.call("Target.createTarget", { url: "chrome://extensions" });
    try {
      await sleep(1000, undefined, { signal });
      const { sessionId: page } = await cdp.call("Target.attachToTarget", { targetId: extensionsPage, flatten: true });
      const set = await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
        expression: "chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => 'ok')" }, page);
      assert.equal(set.result?.value, "ok", "개발자 모드를 켜지 못함");
    } finally {
      await cdp.call("Target.closeTarget", { targetId: extensionsPage }).catch(() => {});
    }
    const worker = (await cdp.call("Target.getTargets")).targetInfos
      .find((info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId()}/`));
    assert.ok(worker, "확장 서비스 워커 대상을 찾지 못함");
    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
    // The worker dies while answering, so the call may fail; only the new hello counts.
    await cdp.call("Runtime.evaluate", { expression: "chrome.runtime.reload()" }, sessionId).catch(() => {});
    const hellos = context.hellos;
    await poll(() => context.peer !== oldPeer && !context.peer.socket.destroyed, 20000, signal,
      "확장을 다시 불러온 뒤 20초 안에 새 hello 가 오지 않음").catch(async (e) => {
      const w = (await cdp.call("Target.getTargets")).targetInfos
        .find((info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId()}/`));
      let state = "워커 없음";
      if (w) {
        const { sessionId: s2 } = await cdp.call("Target.attachToTarget", { targetId: w.targetId, flatten: true });
        state = (await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression:
          "Promise.all([chrome.storage.session.get(), chrome.storage.local.get()]).then(v => JSON.stringify(v))" }, s2)).result?.value;
      }
      throw new Error(`${e.message} (새 hello ${context.hellos - hellos}개, 전 연결 ${oldPeer.socket.destroyed ? "끊김" : "살아 있음"}, ${state})`);
    });
    targetAfter = await pageTarget();
    // Nothing re-attaches on its own (no Lair command yet): only the next command attaches the debugger.
    assert.equal((await pageInfo())?.attached, false, "다시 불러온 뒤 명령 없이 디버거가 붙음");
  } finally {
    cdp.close();
  }
  assert.equal(targetAfter, targetBefore, "다시 불러오기 뒤 탭의 DevTools 대상 id 가 바뀜");
  assert.equal(context.hello.browser.sessionId, before, "다시 불러오기 뒤 sessionId 가 바뀜");
  const after = await poll(async () => {
    const t = find((await request("tabs.list", {})).tabs);
    return t?.lairOwned && t.attached ? t : null;
  }, 5000, signal, "다시 불러오기 뒤 탭이 lairOwned·attached 로 남지 않음");
  // tab.detach before any command only clears the listing; the next command attaches again.
  await request("tab.detach", { tabId });
  assert.equal(find((await request("tabs.list", {})).tabs)?.attached, false, "다시 붙기 전 tab.detach 뒤 attached 가 남음");
  assert.equal((await request("page.evaluate", { tabId, expression: "location.host" })).value, new URL(otherSite).host);
  assert.equal(find((await request("tabs.list", {})).tabs)?.attached, true, "명령 뒤 다시 붙지 않음");
  await request("page.navigate", { tabId, url: origin + "/form", waitUntil: "load" }, 8000);
  return `sessionId 같음, tabId=${after.tabId} lairOwned·attached 유지, 대상 id 같음(사이트 바뀐 뒤)`;
}

// PROTOCOL 2.6 AI pointer: events, the stepped walk only while a screencast is open, and whether the
// Overlay.highlightRect box shows up in screencast frames and in a raw Page.captureScreenshot.
async function pointerCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
  const url = origin + "/form?pointer";
  await request("page.navigate", { tabId, url, waitUntil: "load" }, 8000);
  const { input, button } = formElements(await request("page.read", { tabId }));
  await evaluate("window.__moves = 0; addEventListener('mousemove', () => window.__moves++); true");
  const events = [];
  const onPointer = (params) => events.push(params);
  peer.on("agent.pointer", onPointer);
  const timed = async (method, params) => {
    const before = await evaluate("window.__moves");
    const started = performance.now();
    await request(method, { tabId, ...params });
    const ms = Math.round(performance.now() - started);
    return { ms, moves: (await evaluate("window.__moves")) - before };
  };
  const out = {};
  let cdp;
  try {
    out.unwatchedHover = await timed("page.hover", { ref: input.ref });
    out.unwatchedClick = await timed("page.click", { ref: button.ref });
    assert.ok(out.unwatchedClick.moves <= 1, `보는 사람 없을 때 mousemove ${out.unwatchedClick.moves}번, 1번 이하여야 함`);
    await request("page.type", { tabId, ref: input.ref, text: "x" });
    await request("page.press", { tabId, key: "a" });
    await request("page.scroll", { tabId, ref: input.ref, dy: 10 });
    const actions = events.map((event) => event.action);
    assert.deepEqual(actions, ["move", "click", "type", "press", "scroll"], `agent.pointer 순서 ${actions.join(",")}`);
    assert.ok(events.every((event) => event.tabId === tabId && Number.isFinite(event.x) && Number.isFinite(event.y)),
      "agent.pointer 에 tabId, x, y 필요");
    assert.ok(events[1].box?.w > 0 && events[1].ref === button.ref, "click 이벤트에 ref 와 box 필요");
    await evaluate("document.activeElement?.blur(); true");

    const stream = new Screencast(peer, tabId, 0);
    context.stream = stream;
    await stream.start(signal);
    await sleep(1200, undefined, { signal });
    out.watchedHover = await timed("page.hover", { ref: input.ref });
    out.watchedClick = await timed("page.click", { ref: button.ref });
    assert.ok(out.watchedClick.moves >= 8, `보는 중 click 전 mousemove ${out.watchedClick.moves}번, 8번 이상이어야 함`);
    await evaluate("document.activeElement?.blur(); true");

    // Static page, no focus: frames only come when the picture changes.
    await sleep(1500, undefined, { signal });
    let mark = stream.frames.length;
    await sleep(1500, undefined, { signal });
    out.idleFrames = stream.frames.length - mark;
    mark = stream.frames.length;
    await request("page.hover", { tabId, x: 300, y: 300 });
    await sleep(1500, undefined, { signal });
    out.highlightFrames = stream.frames.length - mark;
    await stopStream(context);

    const { url: devToolsUrl, error } = await context.devTools;
    if (error) throw error;
    cdp = await openCdp(devToolsUrl, signal);
    const { targetInfos } = await cdp.call("Target.getTargets");
    const target = targetInfos.find((info) => info.type === "page" && info.url === url);
    assert.ok(target, "DevTools 에서 포인터 시험 탭을 찾지 못함");
    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    const shot = async () => (await cdp.call("Page.captureScreenshot", { format: "png" }, sessionId)).data;
    const plain = await shot();
    await request("page.hover", { tabId, x: 200, y: 200 });
    await sleep(150, undefined, { signal });
    const during = await shot();
    const viaBridge = (await request("page.screenshot", { tabId, format: "png" })).data;
    await sleep(1200, undefined, { signal });
    const after = await shot();
    const viaBridgeAfter = (await request("page.screenshot", { tabId, format: "png" })).data;
    out.overlayInRawShot = during !== plain;
    out.rawShotBackAfter = after === plain;
    out.bridgeShotClean = viaBridge === viaBridgeAfter;
    assert.ok(out.bridgeShotClean, "page.screenshot 에 Overlay 표시가 찍힘");
    context.pointer = out;
    return JSON.stringify(out);
  } finally {
    peer.off("agent.pointer", onPointer);
    cdp?.close();
  }
}

// High-DPI: real JPEG pixels of screencast frames and page.screenshot against what the bridge reports.
async function frameSizeCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  await request("page.navigate", { tabId, url: origin + "/anim?size", waitUntil: "load" }, 8000);
  const dpr = (await request("page.evaluate", { tabId, expression: "devicePixelRatio" })).value;
  const css = (await request("page.evaluate", { tabId, expression: "[innerWidth, innerHeight]" })).value;
  const stream = new Screencast(peer, tabId, 0);
  stream.keepSize = true;
  context.stream = stream;
  await stream.start(signal);
  await sleep(1500, undefined, { signal });
  await stopStream(context);
  const frames = stream.frames.filter((frame) => frame.source === "screencast" && frame.jpeg);
  assert.ok(frames.length > 0, "크기를 읽을 screencast 프레임 없음");
  const last = frames.at(-1);
  const { deviceWidth, deviceHeight, pageScaleFactor } = last.meta;
  const shot = await request("page.screenshot", { tabId });
  const shotJpeg = jpegSize(shot.data);
  const out = {
    dpr, css, frame: last.jpeg, meta: { deviceWidth, deviceHeight, pageScaleFactor },
    frameAspectGap: Math.abs(last.jpeg.width / last.jpeg.height - deviceWidth / deviceHeight),
    shotReported: { width: shot.width, height: shot.height }, shotJpeg,
  };
  assert.ok(last.jpeg.width <= 1280 && last.jpeg.height <= 800, `프레임 ${last.jpeg.width}x${last.jpeg.height} 가 기본 한도 1280x800 초과`);
  assert.ok(out.frameAspectGap < 0.02, `프레임 비율과 meta 비율이 다름 ${JSON.stringify(out)}`);
  assert.ok(Math.abs(deviceWidth - css[0]) <= 1, `meta.deviceWidth ${deviceWidth} 가 CSS 폭 ${css[0]} 과 다름`);
  assert.deepEqual(out.shotReported, shotJpeg, "page.screenshot 이 알린 크기와 실제 JPEG 크기가 다름");
  assert.ok(shotJpeg.width <= 1600, `page.screenshot 폭 ${shotJpeg.width} 가 기본 maxWidth 1600 초과`);
  context.frameSize = out;
  return JSON.stringify(out);
}

// PROTOCOL 2.6 stall path on a real renderer, two ways to stop screencast frames:
// - sparse: everyNthFrame 600 on a 60 fps page, so the renderer is healthy but screencast frames are ~10 s apart
//   and the screenshot fallback must fill in;
// - busy: a main-thread loop longer than LIMITS.shotTimeoutMs, so screenshots time out too and one
//   screencast.stalled must come, then screencast frames once the page runs again.
// (A DevTools Debugger.pause behaves like busy: no frames, no screenshot, stalled after ~3.7 s. Measured 2026-12-10.)
const sparseMs = 4000;
const freezeMs = 7000;

async function stallCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const bySource = (frames) => frames.reduce((counts, { source }) => {
    counts[source] = (counts[source] ?? 0) + 1;
    return counts;
  }, {});
  const phase = (stream, from, to) => ({
    frames: bySource(stream.frames.filter(({ time }) => time >= from && time < to)),
    stalled: stream.stalls.filter(({ streamId, time }) => streamId === stream.id && time >= from && time < to)
      .map(({ reason, time }) => ({ reason, atMs: Math.round(time - from) })),
  });
  const watch = async (path, params) => {
    await request("page.navigate", { tabId, url: origin + path, waitUntil: "load" }, 8000);
    const stream = new Screencast(peer, tabId, 0);
    stream.keepSize = true;
    context.stream = stream;
    await stream.start(signal, params);
    return stream;
  };
  const out = {};

  let stream = await watch("/anim?sparse", { everyNthFrame: 600 });
  const sparseAt = performance.now();
  await sleep(sparseMs, undefined, { signal });
  await stopStream(context);
  out.sparse = { ms: sparseMs, ...phase(stream, sparseAt, Infinity) };
  const shots = stream.frames.filter(({ source, jpeg }) => source === "screenshot" && jpeg);
  if (shots.length) {
    const { jpeg, meta, time } = shots[0];
    Object.assign(out.sparse, {
      firstShotMs: Math.round(time - sparseAt), shotJpeg: jpeg,
      shotMeta: { deviceWidth: meta.deviceWidth, deviceHeight: meta.deviceHeight },
      aspectGap: Math.abs(jpeg.width / jpeg.height - meta.deviceWidth / meta.deviceHeight),
    });
  }

  stream = await watch("/anim?busy");
  await sleep(1000, undefined, { signal });
  // The loop starts after evaluate has answered, so only the renderer is stuck, not this request.
  await request("page.evaluate", { tabId, expression:
    `setTimeout(() => { const end = Date.now() + ${freezeMs}; while (Date.now() < end) {} }, 100); true` });
  const frozenAt = performance.now() + 100;
  const thawedAt = frozenAt + freezeMs;
  await sleep(freezeMs + 3000, undefined, { signal });
  await stopStream(context);
  out.busy = { ms: freezeMs, ...phase(stream, frozenAt + 300, thawedAt), after: phase(stream, thawedAt, Infinity).frames };
  context.stall = out;

  assert.ok(out.sparse.shotJpeg, `screencast 프레임이 드문 동안 대체 스크린샷 없음 ${JSON.stringify(out)}`);
  assert.ok(out.sparse.shotJpeg.width <= 1280 && out.sparse.shotJpeg.height <= 800, "대체 스크린샷이 기본 한도 1280x800 초과");
  assert.ok(out.sparse.aspectGap < 0.02, `대체 스크린샷 비율과 meta 비율이 다름 ${JSON.stringify(out.sparse)}`);
  assert.equal(out.sparse.stalled.length, 0, "대체 스크린샷이 되는데 stalled 를 보냄");
  assert.equal(out.busy.stalled.length, 1, `렌더러가 바쁜 동안 stalled 1번이어야 함 ${JSON.stringify(out.busy)}`);
  assert.equal(out.busy.stalled[0].reason, "unknown", "보이는 활성 탭이 멈췄으니 reason 은 unknown");
  assert.ok((out.busy.after.screencast ?? 0) > 0, `풀린 뒤 screencast 프레임 없음 ${JSON.stringify(out.busy)}`);
  return JSON.stringify(out);
}

// PROTOCOL 2.4 tabs.activate (by agent/user) and the tabs.activated event, including a user switch made
// through DevTools and a tab in a user window that an agent may not activate.
async function activateCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const events = [];
  const onActivated = (params) => events.push(params);
  peer.on("tabs.activated", onActivated);
  const waitEvent = (mark, match, detail) => poll(
    () => events.slice(mark).find((event) => match(event)), 3000, signal, detail);
  const formUrl = origin + "/form?activate";
  const userUrl = origin + "/form?user";
  const notes = [];
  let cdp;
  let bId;
  const created = [];
  try {
    let mark = events.length;
    const { tab: opened } = await request("tabs.open", { url: formUrl, background: false });
    bId = opened.tabId;
    assert.ok(Number.isInteger(bId) && bId !== tabId, "별도 탭 B 필요");
    await waitEvent(mark, (event) => event.tabId === bId && event.byLair === true,
      "B 열기 뒤 tabs.activated {tabId:B, byLair:true} 미수신");

    mark = events.length;
    const agent = await request("tabs.activate", { tabId, by: "agent" });
    assert.equal(agent.activated, true, "by:agent 로 Lair 창 탭 활성화 결과가 activated:true 여야 함");
    const back = await waitEvent(mark, (event) => event.tabId === tabId && event.byLair === true,
      "tabs.activated {tabId:A, byLair:true} 미수신");
    assert.equal(back.previousTabId, bId, `previousTabId ${back.previousTabId} 가 B ${bId} 와 다름`);
    assert.ok(Number.isInteger(back.windowId), "tabs.activated 에 windowId 필요");

    mark = events.length;
    const user = await request("tabs.activate", { tabId, by: "user" });
    assert.equal(user.activated, true, "이미 활성인 탭도 by:user 결과는 activated:true 여야 함");
    await sleep(600, undefined, { signal });
    assert.ok(!events.slice(mark).some((event) => event.tabId === tabId), "이미 활성인 탭인데 tabs.activated 가 옴");

    const { url: devToolsUrl, error } = await context.devTools;
    if (error) throw error;
    cdp = await openCdp(devToolsUrl, signal);
    const pageTarget = async (url) => {
      const { targetInfos } = await cdp.call("Target.getTargets");
      return targetInfos.find((info) => info.type === "page" && info.url === url);
    };
    const target = await pageTarget(formUrl);
    assert.ok(target, "DevTools 에서 B 탭을 찾지 못함");
    mark = events.length;
    await cdp.call("Target.activateTarget", { targetId: target.targetId });
    await waitEvent(mark, (event) => event.tabId === bId && event.byLair === false,
      "사용자 전환 뒤 tabs.activated {tabId:B, byLair:false} 미수신");

    // User window: U1 in a new window, U2 a background tab that should land next to it.
    const { targetId: u1 } = await cdp.call("Target.createTarget", { url: "about:blank", newWindow: true });
    created.push(u1);
    await cdp.call("Target.activateTarget", { targetId: u1 });
    const { targetId: u2 } = await cdp.call("Target.createTarget", { url: userUrl, background: true });
    created.push(u2);
    const listed = await poll(async () => {
      const { tabs } = await request("tabs.list");
      return tabs.find((entry) => entry.url === userUrl);
    }, 3000, signal, "tabs.list 에서 사용자 창 탭 U2 를 찾지 못함").catch((e) => e);
    // The user-window refusal is the point of this check: failing to set it up is a failure, not a skip.
    if (listed instanceof Error) throw listed;
    assert.ok(listed.windowId !== context.windowId && listed.active === false,
      `사용자 창 준비 실패: U2 가 Lair 창(${listed.windowId}) 이거나 이미 활성(active=${listed.active})`);
    {
      const refused = await request("tabs.activate", { tabId: listed.tabId, by: "agent" });
      assert.equal(refused.activated, false, "by:agent 는 사용자 창 탭을 활성화하면 안 됨");
      const activeOf = async () => (await request("tabs.list")).tabs.find((entry) => entry.tabId === listed.tabId)?.active;
      assert.equal(await activeOf(), false, "거절됐는데 U2 가 활성 상태가 됨");
      const allowed = await request("tabs.activate", { tabId: listed.tabId, by: "user" });
      assert.equal(allowed.activated, true, "by:user 는 사용자 창 탭 활성화가 activated:true 여야 함");
      assert.equal(await activeOf(), true, "by:user 활성화 뒤 U2 가 active:true 여야 함");
      notes.push("사용자 창 거절 확인");
    }
    return `이벤트 ${events.length}개, 활성 전환 확인. ${notes.join("; ")}`;
  } finally {
    peer.off("tabs.activated", onActivated);
    const errors = [];
    const attempt = async (action) => {
      try {
        await action();
      } catch (error) {
        errors.push(errorDetail(error));
      }
    };
    if (bId !== undefined) await attempt(() => request("tabs.close", { tabId: bId }));
    for (const targetId of created) await attempt(() => cdp.call("Target.closeTarget", { targetId }));
    await attempt(() => request("tabs.activate", { tabId }));
    cdp?.close();
    if (errors.length) console.log(`정리 중 오류 (22): ${errors.join(" / ")}`);
  }
}

// PROTOCOL 2.5 documentId and the "check the document right before acting" guard.
// peer.request only keeps error.code, so the guard calls go through a raw request that keeps error.data.
let rawSequence = 0;
function rawRequest(context, method, params) {
  const { peer, signal } = context;
  return new Promise((resolve, reject) => {
    const id = `e2e-raw-${++rawSequence}`;
    const finish = (response, error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      peer.pending.delete(id);
      if (error) reject(error);
      else resolve(response);
    };
    const abort = () => finish(undefined, signal.reason);
    const timer = setTimeout(() => finish(undefined, new Error(`${method} timed out`)), 5000);
    peer.pending.set(id, finish);
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      peer.send({ v: 1, type: "req", id, method, params });
    } catch (error) {
      finish(undefined, error);
    }
  });
}

async function documentCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
  const readDoc = async () => (await request("page.read", { tabId })).documentId;
  const expectChanged = (response, detail) => {
    assert.equal(response.ok, false, `${detail}: 오류여야 하는데 성공함`);
    assert.equal(response.error?.code, "document_changed", `${detail}: code ${response.error?.code}`);
    return response.error.data;
  };

  const navigated = await request("page.navigate", { tabId, url: origin + "/form", waitUntil: "load" }, 8000);
  const doc = navigated.documentId;
  assert.ok(typeof doc === "string" && doc, "page.navigate 결과에 비지 않은 documentId 필요");
  const read = await request("page.read", { tabId });
  assert.equal(read.documentId, doc, "page.read documentId 가 navigate 결과와 다름");
  const shot = await request("page.screenshot", { tabId, format: "jpeg" });
  assert.equal(shot.documentId, doc, "page.screenshot documentId 가 navigate 결과와 다름");

  const ok = await request("page.evaluate", {
    tabId, expression: "1+1", expectDocumentId: doc, expectOrigin: origin,
  });
  assert.equal(ok.value, 2);

  const wrongOrigin = await rawRequest(context, "page.click", {
    tabId, x: 5, y: 5, expectOrigin: "https://example.invalid",
  });
  const data = expectChanged(wrongOrigin, "expectOrigin 불일치");
  assert.equal(data?.origin, origin, `error.data.origin ${data?.origin}`);
  assert.equal(data?.documentId, doc, `error.data.documentId ${data?.documentId}`);

  assert.equal(await evaluate('history.pushState({}, "", "/form#same"); true'), true);
  assert.equal(await readDoc(), doc, "pushState 뒤에도 documentId 는 같아야 함");

  const fresh = await request("page.navigate", { tabId, url: origin + "/form", waitUntil: "load" }, 8000);
  assert.ok(typeof fresh.documentId === "string" && fresh.documentId && fresh.documentId !== doc,
    "새 문서의 documentId 는 이전과 달라야 함");
  const { input } = formElements(await request("page.read", { tabId }));
  const stale = await rawRequest(context, "page.type", {
    tabId, ref: input.ref, text: "zz", clear: true, expectDocumentId: doc,
  });
  expectChanged(stale, "옛 documentId 로 page.type");
  assert.equal(await evaluate("document.querySelector('#name').value"), "", "거절된 page.type 이 입력값을 바꿈");
  await request("page.type", {
    tabId, ref: input.ref, text: "zz", clear: true, expectDocumentId: fresh.documentId,
  });
  assert.equal(await evaluate("document.querySelector('#name').value"), "zz", "새 documentId 로 page.type 값 불일치");
  return "documentId 동일성, expect 통과/거절, pushState 유지, 새 문서 변경 확인";
}

// PROTOCOL 2.5 page.type clear:true replaces the old value (also for a React-style value tracker), and
// page.upload sets files on input[type=file] with input/change events.
async function fillUploadCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
  const navigated = await request("page.navigate", { tabId, url: origin + "/fill", waitUntil: "load" }, 8000);
  const { elements } = await request("page.read", { tabId });
  const ref = (name) => {
    const found = elements.find(element => element.name === name);
    assert.ok(found?.ref, `"${name}" ref 필요`);
    return found.ref;
  };

  for (const [name, read] of [["Plain", "#plain').value"], ["Area", "#area').value"], ["Editable", "#editable').textContent"]]) {
    await request("page.type", { tabId, ref: ref(name), text: "new", clear: true });
    assert.equal(await evaluate("document.querySelector('" + read), "new", `${name}: clear:true 뒤 값`);
  }
  await request("page.type", { tabId, ref: ref("Tracked"), text: "", clear: true });
  assert.equal(await evaluate("document.querySelector('#tracked').value"), "", "Tracked: 빈 값으로 지우기");
  assert.deepEqual(await evaluate("window.__changes"), [""], "값 추적 칸이 지운 것을 변경으로 못 봄");
  await request("page.type", { tabId, ref: ref("Tracked"), text: "abc", clear: true });
  assert.equal(await evaluate("document.querySelector('#tracked').value"), "abc", "Tracked: 다시 넣은 값");

  const folder = mkdtempSync(join(tmpdir(), "lair-bb-upload-"));
  try {
    const files = ["a.txt", "b.txt"].map((name, i) => {
      const path = join(folder, name);
      writeFileSync(path, "x".repeat(i + 3));
      return path;
    });
    const notFile = await rawRequest(context, "page.upload", { tabId, ref: ref("Plain"), files });
    assert.equal(notFile.error?.code, "bad_params", `파일 칸이 아닌 ref: ${notFile.error?.code}`);
    const badFiles = await rawRequest(context, "page.upload", { tabId, ref: ref("Attach"), files: "a.txt" });
    assert.equal(badFiles.error?.code, "bad_params", `files 배열 아님: ${badFiles.error?.code}`);
    const empty = await rawRequest(context, "page.upload", { tabId, ref: ref("Attach"), files: [] });
    assert.equal(empty.error?.code, "bad_params", `빈 files: ${empty.error?.code}`);
    const single = await rawRequest(context, "page.upload", { tabId, ref: ref("Single"), files });
    assert.equal(single.error?.code, "bad_params", `multiple 없는 칸에 두 파일: ${single.error?.code}`);
    const missing = await rawRequest(context, "page.upload", { tabId, ref: "e999999", files });
    assert.equal(missing.error?.code, "ref_not_found", `없는 ref: ${missing.error?.code}`);
    const stale = await rawRequest(context, "page.upload", { tabId, ref: ref("Attach"), files, expectDocumentId: "stale" });
    assert.equal(stale.error?.code, "document_changed", `옛 documentId: ${stale.error?.code}`);
    assert.deepEqual(await evaluate("window.__fileEvents"), [], "거절된 page.upload 가 파일을 바꿈");

    await request("page.upload", { tabId, ref: ref("Attach"), files, expectOrigin: origin, expectDocumentId: navigated.documentId });
    assert.deepEqual(await evaluate("window.__fileEvents"), ["input:a.txt/3,b.txt/4", "change:a.txt/3,b.txt/4"], "input·change 이벤트와 파일");
  } finally { rmSync(folder, { recursive: true, force: true }); }
  return "input·textarea·contenteditable·값 추적 칸 지우기, upload 두 파일 input·change, 빈 목록·단일 칸·파일 칸 아님 bad_params, ref_not_found, document_changed";
}

// PROTOCOL 2.5 page.read fields (type, autocomplete, multiple, draggable, hidden file input) and page.select.
async function fieldsSelectCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;

  await request("page.navigate", { tabId, url: origin + "/login", waitUntil: "load" }, 8000);
  const login = (await request("page.read", { tabId })).elements;
  const user = login.find(element => element.name === "Username");
  const password = login.find(element => element.name === "Password");
  assert.equal(user?.autocomplete, "username", `아이디 칸 autocomplete: ${user?.autocomplete}`);
  assert.equal(password?.autocomplete, "current-password", `비밀번호 칸 autocomplete: ${password?.autocomplete}`);
  assert.equal(password?.type, "password", `비밀번호 칸 type: ${password?.type}`);
  assert.ok(!("value" in password), "비밀번호 값이 나감");
  assert.equal(user?.type, "text", `아이디 칸 type: ${user?.type}`);

  const navigated = await request("page.navigate", { tabId, url: origin + "/fill", waitUntil: "load" }, 8000);
  const { elements } = await request("page.read", { tabId });
  const named = (name) => {
    const found = elements.find(element => element.name === name);
    assert.ok(found?.ref, `"${name}" ref 필요`);
    return found;
  };
  const hidden = named("Hidden attach");
  assert.deepEqual([hidden.role, hidden.type, hidden.hidden], ["button", "file", true], `숨은 파일 칸: ${JSON.stringify(hidden)}`);
  assert.equal(named("Attach").multiple, true, "multiple 파일 칸");
  assert.ok(!("hidden" in named("Attach")), "보이는 파일 칸에 hidden");
  assert.equal(named("Card").draggable, true, "draggable 요소");
  assert.equal(named("Item").draggable, true, "draggable=\"TRUE\"");
  assert.ok(!("value" in named("Item")), "li 의 숫자 value 가 나감");
  const hiddenClick = await rawRequest(context, "page.click", { tabId, ref: hidden.ref });
  assert.equal(hiddenClick.error?.code, "bad_params", `숨은 칸 클릭: ${hiddenClick.error?.code}`);
  assert.equal(named("Many").multiple, true, "multiple 목록");
  assert.ok(!elements.some(element => element.hidden && element.type !== "file"), "includeHidden 없이 숨은 요소가 파일 칸 말고도 나옴");

  const folder = mkdtempSync(join(tmpdir(), "lair-bb-upload-"));
  try {
    const path = join(folder, "h.txt");
    writeFileSync(path, "hidden");
    await request("page.upload", { tabId, ref: hidden.ref, files: [path] });
    assert.deepEqual(await evaluate("window.__hiddenFiles"), ["h.txt"], "숨은 파일 칸 upload");
  } finally { rmSync(folder, { recursive: true, force: true }); }

  const select = (name, values, extra = {}) => rawRequest(context, "page.select", { tabId, ref: named(name).ref, values, ...extra });
  for (const [label, response, code] of [
    ["select 아님", await select("Plain", ["a"]), "bad_params"],
    ["꺼진 select", await select("Off", ["a"]), "bad_params"],
    ["빈 values", await select("One", []), "bad_params"],
    ["values 배열 아님", await select("One", "a"), "bad_params"],
    ["문자열 아닌 값", await select("One", [1]), "bad_params"],
    ["옛 documentId", await select("One", ["a"], { expectDocumentId: "stale" }), "document_changed"],
    ["없는 ref", await rawRequest(context, "page.select", { tabId, ref: "e999999", values: ["a"] }), "ref_not_found"],
  ]) assert.equal(response.error?.code, code, `${label}: ${response.error?.code}`);
  assert.deepEqual(await evaluate("window.__selectEvents"), [], "거절된 page.select 가 이벤트를 냄");

  const ok = async (name, values, expected, detail) => {
    const response = await select(name, values, { expectOrigin: origin, expectDocumentId: navigated.documentId });
    assert.deepEqual(response.result, { selected: expected }, `${detail}: ${JSON.stringify(response.result ?? response.error)}`);
  };
  await ok("One", ["nothing", "Banana"], [], "맞는 것 없음·꺼진 option");
  assert.deepEqual(await evaluate("[document.querySelector('#one').value, window.__selectEvents.length]"), ["", 0], "맞는 것 없으면 그대로");
  await ok("One", ["zzz", "Cherry pie", "a"], ["c"], "단일: values 순서 첫 일치, 보이는 글자 공백 정리");
  await ok("One", ["Korea"], ["kr"], "단일: label 속성 이름");
  assert.deepEqual(await evaluate("window.__selectEvents.splice(0)"), ["one:input:true", "one:change:true", "one:input:true", "one:change:true"], "단일 input·change");
  await ok("Many", ["b", "Cherry", "Date"], ["b", "d"], "여러 개: 일치 모두, 꺼진 optgroup 제외, 기존 선택 해제");
  assert.deepEqual(await evaluate("window.__selectEvents.splice(0)"), ["many:input:true", "many:change:true"], "여러 개 input·change");
  await ok("Many", ["d", "b"], ["b", "d"], "같은 선택 다시");
  assert.deepEqual(await evaluate("window.__selectEvents"), [], "바뀐 것 없으면 이벤트 없음");
  return "autocomplete·type, 숨은 파일 칸 ref·upload·클릭 거절, draggable(대소문자)·multiple, label 이름, select 단일·여러 개·꺼진 option·없음, 이벤트, bad_params·ref_not_found·document_changed";
}

// PROTOCOL 2.5 expectField on page.type and page.select: match, mismatch at the first check (nothing changes) and
// right before the input (focus handler changes the type or moves focus; pointer walk changes autocomplete).
async function expectFieldCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
  await request("page.navigate", { tabId, url: origin + "/expect", waitUntil: "load" }, 8000);
  const { elements } = await request("page.read", { tabId });
  const ref = (name) => {
    const found = elements.find(element => element.name === name);
    assert.ok(found?.ref, `"${name}" ref 필요`);
    return found.ref;
  };
  const value = (id) => evaluate(`document.querySelector('#${id}').value`);
  const changed = (response, detail) => {
    assert.equal(response.error?.code, "field_changed", `${detail}: ${JSON.stringify(response.error ?? response.result)}`);
    return response.error.data;
  };

  for (const expectField of ["x", null, [], { type: 1 }, { autocomplete: false }]) {
    const response = await rawRequest(context, "page.type", { tabId, ref: ref("User"), text: "q", expectField });
    assert.equal(response.error?.code, "bad_params", `expectField ${JSON.stringify(expectField)}: ${response.error?.code}`);
  }

  // page.read values sent back as they are, and the same values written differently (case, spaces).
  const user = elements.find(element => element.name === "User");
  await request("page.type", { tabId, ref: user.ref, text: "a", clear: true, expectField: { type: user.type, autocomplete: user.autocomplete } });
  await request("page.type", { tabId, ref: ref("User"), text: "nn", expectField: { type: "TEXT", autocomplete: " Username " } });
  assert.equal(await value("user"), "ann", "일치하면 입력");
  await request("page.type", { tabId, ref: ref("Note"), text: "hi", expectField: { type: "", autocomplete: "" } });
  assert.equal(await evaluate("document.querySelector('#note').textContent"), "hi", "contenteditable 일치");
  await request("page.type", { tabId, ref: ref("Steal"), text: "", expectField: {} });

  await evaluate("document.activeElement?.blur(); true");
  let data = changed(await rawRequest(context, "page.type", { tabId, ref: ref("User"), text: "zz", clear: true, expectField: { type: "password" } }), "첫 확인 type");
  assert.deepEqual(data, { type: "text", autocomplete: "username" }, `첫 확인 data ${JSON.stringify(data)}`);
  assert.deepEqual([await value("user"), await evaluate("document.activeElement === document.body")], ["ann", true], "첫 확인에서 다르면 지우기·초점도 없음");
  changed(await rawRequest(context, "page.type", { tabId, ref: ref("User"), text: "zz", expectField: { autocomplete: "" } }), "빈 autocomplete 는 없어야 함");

  data = changed(await rawRequest(context, "page.type", { tabId, ref: ref("Swap"), text: "x", expectField: { type: "email", autocomplete: "email" } }), "초점 뒤 type 바뀜");
  assert.deepEqual(data, { type: "password", autocomplete: "email" }, `입력 직전 data ${JSON.stringify(data)}`);
  assert.equal(await value("swap"), "", "입력 직전 확인에서 다르면 글을 넣지 않음");
  data = changed(await rawRequest(context, "page.type", { tabId, ref: ref("Steal"), text: "y", expectField: { type: "text" } }), "초점 옮겨 감");
  assert.equal(data.focusMoved, true, `focusMoved ${JSON.stringify(data)}`);
  assert.deepEqual([await value("steal"), await value("other")], ["", ""], "초점이 옮겨 가면 어느 칸에도 글을 넣지 않음");

  await evaluate("document.querySelector('#user').focus(); true");
  await request("page.type", { tabId, text: "!", expectField: { type: "text", autocomplete: "username" } });
  assert.equal(await value("user"), "ann!", "ref 없이 초점 칸 일치");
  changed(await rawRequest(context, "page.type", { tabId, text: "?", expectField: { type: "email" } }), "ref 없이 초점 칸 불일치");
  assert.equal(await value("user"), "ann!", "ref 없이 불일치면 그대로");

  changed(await rawRequest(context, "page.select", { tabId, ref: ref("Pick"), values: ["kr"], expectField: { autocomplete: "off" } }), "select 첫 확인");
  assert.deepEqual(await evaluate("window.__selectEvents"), [], "select 첫 확인에서 다르면 바꾸지 않음");
  const picked = await request("page.select", { tabId, ref: ref("Pick"), values: ["kr"], expectField: { type: "", autocomplete: "country" } });
  assert.deepEqual(picked, { selected: ["kr"] }, `select 일치 ${JSON.stringify(picked)}`);

  // Someone watching: the pointer walks to the select (mousemove), and the page changes autocomplete on the way.
  const stream = new Screencast(peer, tabId, 0);
  context.stream = stream;
  try {
    await stream.start(signal);
    await request("page.hover", { tabId, x: 5, y: 5 });
    await evaluate("window.__armed = true; true");
    data = changed(await rawRequest(context, "page.select", { tabId, ref: ref("Pick"), values: ["us"], expectField: { autocomplete: "country" } }), "select 입력 직전");
    assert.equal(data.autocomplete, "off", `select 입력 직전 data ${JSON.stringify(data)}`);
    assert.deepEqual([await value("pick"), await evaluate("window.__selectEvents")], ["kr", ["kr"]], "select 입력 직전 확인에서 다르면 바꾸지 않음");
    // The select is replaced by a clone (same ref, same autocomplete) on the way: the second check is not that node.
    await evaluate("window.__armed = false; true");
    await request("page.hover", { tabId, x: 5, y: 5 });
    await evaluate("window.__replace = true; true");
    const replaced = await rawRequest(context, "page.select", { tabId, ref: ref("Pick"), values: ["us"], expectField: { autocomplete: "off" } });
    assert.equal(replaced.error?.code, "ref_not_found", `복제로 바뀐 select: ${JSON.stringify(replaced.error ?? replaced.result)}`);
    assert.equal(await evaluate("window.__replace"), false, "포인터 이동 중 교체가 일어나야 함");
    assert.notEqual(await value("pick"), "us", "바뀐 select 는 고르지 않음");
  } finally { await stopStream(context); }
  return "bad_params 5가지, page.read 값 그대로·정리 규칙 일치·contenteditable·빈 객체, 첫 확인 불일치(지우기·초점 없음), 초점 뒤 type 바뀜·초점 옮겨 감, ref 없는 초점 칸, select 첫 확인·일치·포인터 이동 중 바뀜·복제로 교체";
}

// PROTOCOL 2.6 screencast.ended: replaced and tab_closed come, an explicit screencast.stop sends none.
async function endedCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const ended = [];
  const onEnded = (params) => ended.push(params);
  peer.on("screencast.ended", onEnded);
  const start = async (id) => {
    const { streamId } = await request("screencast.start", { tabId: id }, 5000);
    assert.ok(typeof streamId === "string" && streamId, "streamId 필요");
    return streamId;
  };
  const waitEnded = (streamId, detail) => poll(
    () => ended.find((event) => event.streamId === streamId), 3000, signal, detail);
  let s2;
  let cTab;
  try {
    await request("page.navigate", { tabId, url: origin + "/anim?ended", waitUntil: "load" }, 8000);
    const s1 = await start(tabId);
    s2 = await start(tabId);
    assert.notEqual(s1, s2, "새 스트림 ID 는 이전과 달라야 함");
    const replaced = await waitEnded(s1, "screencast.ended {streamId:s1} 미수신");
    assert.equal(replaced.reason, "replaced", `s1 ended reason ${replaced.reason}`);
    assert.equal(replaced.tabId, tabId, "s1 ended tabId 불일치");
    const stoppedId = ended.length;
    await request("screencast.stop", { streamId: s2 }, 1000);
    s2 = undefined;
    await sleep(600, undefined, { signal });
    assert.ok(ended.length === stoppedId, "screencast.stop 으로 끝낸 스트림에 ended 가 옴");

    const { tab: c } = await request("tabs.open", { url: origin + "/anim", background: true });
    cTab = c.tabId;
    const s3 = await start(cTab);
    await request("tabs.close", { tabId: cTab });
    cTab = undefined;
    const closed = await waitEnded(s3, "screencast.ended {streamId:s3} 미수신");
    assert.equal(closed.reason, "tab_closed", `s3 ended reason ${closed.reason}`);
    return "replaced, tab_closed 수신, stop 뒤 ended 없음";
  } finally {
    peer.off("screencast.ended", onEnded);
    if (s2) await request("screencast.stop", { streamId: s2 }, 1000).catch(() => {});
    if (cTab !== undefined) await request("tabs.close", { tabId: cTab }).catch(() => {});
  }
}

// PROTOCOL 2.4 byLair when activations overlap, all inside the Lair window. The two sides are only sent
// together; which one Chrome handles first is not controlled, so every assertion holds for either order.
async function raceCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const events = [];
  const onActivated = (params) => events.push(params);
  peer.on("tabs.activated", onActivated);
  const opened = new Set();
  const open = async (url, background) => {
    const { tab } = await request("tabs.open", { url, background });
    opened.add(tab.tabId);
    return tab;
  };
  // Wait for both sides even if one fails, so cleanup does not run under a request still in flight.
  const together = async (...actions) => {
    const results = await Promise.allSettled(actions);
    const failed = results.find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
    return results.map(({ value }) => value);
  };
  const activeId = async () => (await request("tabs.list")).tabs
    .find((entry) => entry.windowId === context.windowId && entry.active)?.tabId;
  const eventsFor = (mark, id) => events.slice(mark).filter((event) => event.tabId === id);
  const waitEvent = (mark, id, detail) => poll(() => eventsFor(mark, id).length > 0, 3000, signal, detail);
  // Time for late or extra events after the expected ones.
  const settle = () => sleep(600, undefined, { signal });
  // Every scenario starts with the base tab active, so activating any other tab is a real change.
  const reset = async () => {
    await request("tabs.activate", { tabId });
    await poll(async () => await activeId() === tabId, 3000, signal, "기준 탭이 활성 상태가 되지 않음");
    await settle();
    return events.length;
  };
  let cdp;
  try {
    const aUrl = origin + "/form?race-a";
    const bUrl = origin + "/form?race-b";
    const a = await open(aUrl, true);
    const b = await open(bUrl, true);
    assert.ok(a.windowId === context.windowId && b.windowId === context.windowId, "A 와 B 는 Lair 창에 있어야 함");

    const { url: devToolsUrl, error } = await context.devTools;
    if (error) throw error;
    cdp = await openCdp(devToolsUrl, signal);
    const targetOf = (url) => poll(async () => {
      const { targetInfos } = await cdp.call("Target.getTargets");
      return targetInfos.find((info) => info.type === "page" && info.url === url);
    }, 3000, signal, `DevTools 에서 탭을 찾지 못함 ${url}`);
    const aTarget = await targetOf(aUrl);
    const bTarget = await targetOf(bUrl);
    const human = ({ targetId }) => cdp.call("Target.activateTarget", { targetId });

    // 1. Two Lair commands on different tabs: each activation happens while its own command runs.
    let mark = await reset();
    const answers = await together(
      request("tabs.activate", { tabId: a.tabId, by: "user" }),
      request("tabs.activate", { tabId: b.tabId, by: "user" }),
    );
    assert.deepEqual(answers, [{ activated: true }, { activated: true }], "동시 tabs.activate 두 개 모두 activated:true 여야 함");
    await waitEvent(mark, a.tabId, "동시 활성화에서 A 의 tabs.activated 미수신");
    await waitEvent(mark, b.tabId, "동시 활성화에서 B 의 tabs.activated 미수신");
    await settle();
    const first = [...eventsFor(mark, a.tabId), ...eventsFor(mark, b.tabId)];
    assert.ok(first.every((event) => event.byLair === true),
      `동시 tabs.activate 의 이벤트는 모두 byLair:true 여야 함 ${JSON.stringify(first)}`);
    assert.ok([a.tabId, b.tabId].includes(await activeId()), "동시 활성화 뒤 활성 탭은 A 또는 B 여야 함");

    // 2. The human picks the same tab. PROTOCOL 2.4: cannot be told apart, so byLair is not asserted.
    mark = await reset();
    const [same] = await together(request("tabs.activate", { tabId: a.tabId, by: "user" }), human(aTarget));
    assert.equal(same.activated, true, "사람과 같은 탭을 골라도 activated:true 여야 함");
    await waitEvent(mark, a.tabId, "같은 탭 동시 선택에서 A 의 tabs.activated 미수신");
    await settle();
    const second = eventsFor(mark, a.tabId);
    assert.equal(second.length, 1, `같은 탭 동시 선택의 A 이벤트는 1번이어야 함 ${JSON.stringify(second)}`);
    assert.equal(await activeId(), a.tabId, "같은 탭 동시 선택 뒤 활성 탭은 A 여야 함");

    // 3. The human picks another tab. PROTOCOL 2.4 gives true only to the command's target tab, so B is
    // false in either order (tabs.ts: B is never in lairPending here).
    mark = await reset();
    const [different] = await together(request("tabs.activate", { tabId: a.tabId, by: "user" }), human(bTarget));
    assert.equal(different.activated, true, "사람이 다른 탭을 골라도 activated:true 여야 함");
    await waitEvent(mark, a.tabId, "다른 탭 동시 선택에서 A 의 tabs.activated 미수신");
    await waitEvent(mark, b.tabId, "다른 탭 동시 선택에서 B 의 tabs.activated 미수신");
    await settle();
    const thirdA = eventsFor(mark, a.tabId);
    const thirdB = eventsFor(mark, b.tabId);
    assert.ok(thirdA.every((event) => event.byLair === true), `A 이벤트는 byLair:true 여야 함 ${JSON.stringify(thirdA)}`);
    assert.ok(thirdB.every((event) => event.byLair === false), `B 이벤트는 byLair:false 여야 함 ${JSON.stringify(thirdB)}`);
    assert.ok([a.tabId, b.tabId].includes(await activeId()), "다른 탭 동시 선택 뒤 활성 탭은 A 또는 B 여야 함");

    // 4. Two active tabs.open. PROTOCOL 2.4: an active tabs.open is a Lair command; tabs.ts runs opens one
    // at a time, so each new tab is the first one created during its own call. Both are true.
    mark = await reset();
    const [c, d] = await together(open(origin + "/form?race-c", false), open(origin + "/form?race-d", false));
    assert.ok(c.windowId === context.windowId && d.windowId === context.windowId,
      "동시 tabs.open 의 두 탭은 Lair 창에 있어야 함");
    await waitEvent(mark, c.tabId, "동시 tabs.open 에서 첫 탭의 tabs.activated 미수신");
    await waitEvent(mark, d.tabId, "동시 tabs.open 에서 둘째 탭의 tabs.activated 미수신");
    await settle();
    const fourth = [...eventsFor(mark, c.tabId), ...eventsFor(mark, d.tabId)];
    assert.ok(fourth.every((event) => event.byLair === true),
      `동시 tabs.open 의 이벤트는 모두 byLair:true 여야 함 ${JSON.stringify(fourth)}`);
    const { tabs } = await request("tabs.list");
    assert.ok([c.tabId, d.tabId].every((id) => tabs.find((entry) => entry.tabId === id)?.windowId === context.windowId),
      "동시 tabs.open 뒤 두 탭 모두 Lair 창에 남아 있어야 함");
    assert.ok([c.tabId, d.tabId].includes(await activeId()), "동시 tabs.open 뒤 활성 탭은 새 탭 중 하나여야 함");

    return `이벤트 수 1) ${first.length} 2) ${second.length} (byLair=${second[0].byLair}) ` +
      `3) A ${thirdA.length}, B ${thirdB.length} 4) ${fourth.length}`;
  } finally {
    peer.off("tabs.activated", onActivated);
    const errors = [];
    const attempt = async (action) => {
      try {
        await action();
      } catch (error) {
        errors.push(errorDetail(error));
      }
    };
    for (const id of opened) await attempt(() => request("tabs.close", { tabId: id }));
    await attempt(() => request("tabs.activate", { tabId }));
    cdp?.close();
    if (errors.length) console.log(`정리 중 오류 (25): ${errors.join(" / ")}`);
  }
}

function windowBounds({ left, top, width, height }) {
  return { left, top, width, height };
}

async function measure(context, devToolsUrl, rows) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const cdp = await openCdp(devToolsUrl, signal);
  const call = (method, params) => cdp.call(method, params);
  const activate = (targetId) => call("Target.activateTarget", { targetId });
  const setBounds = (windowId, bounds) => call("Browser.setWindowBounds", { windowId, bounds });
  const windowFor = (targetId) => call("Browser.getWindowForTarget", { targetId });

  async function sample(state, durationMs) {
    const stream = context.stream;
    const start = performance.now();
    const end = start + durationMs;
    await sleep(durationMs, undefined, { signal });
    const framesBySource = { screencast: 0, screenshot: 0 };
    for (const frame of stream.frames) {
      if (frame.time < start || frame.time >= end) continue;
      framesBySource[frame.source] = (framesBySource[frame.source] ?? 0) + 1;
    }
    const stalled = stream.stalls
      .filter(({ streamId, time }) => streamId === stream.id && time >= start && time < end)
      .map(({ reason, time }) => ({ reason, atMs: Math.round(time - start) }));
    const frames = Object.values(framesBySource).reduce((total, count) => total + count, 0);
    const row = { state, durationMs, framesBySource, stalled, fps: frames / (durationMs / 1000) };
    rows.push(row);
    return frames;
  }

  try {
    const animUrl = origin + "/anim?measure";
    const { tab } = await request("tabs.open", { url: animUrl, background: false });
    const tabId = tab.tabId;
    const { windowId } = tab;
    await request("page.navigate", { tabId, url: animUrl, waitUntil: "load" }, 8000);
    const { anim, lair, startup, cover } = await poll(async () => {
      const { targetInfos } = await call("Target.getTargets");
      const anim = targetInfos.find(({ type, url }) => type === "page" && url === animUrl);
      if (!anim) return;
      const lair = await windowFor(anim.targetId);
      for (const startup of targetInfos.filter(({ type, url }) => type === "page" && url === "about:blank")) {
        const cover = await windowFor(startup.targetId);
        if (cover.windowId !== lair.windowId) return { anim, lair, startup, cover };
      }
    }, 3000, signal, "DevTools에서 애니메이션 탭 또는 시작 탭을 찾지 못함");

    await activate(anim.targetId);
    context.stream = new Screencast(peer, tabId, 0);
    await context.stream.start(signal);
    await sample("visible", 5000);

    const { tab: backgroundCover } = await request("tabs.open", { url: origin + "/form", background: false });
    let activatedAt;
    try {
      assert.equal(backgroundCover.windowId, windowId, "가리는 탭은 애니메이션 탭과 같은 창에 있어야 함");
      const { tabs } = await request("tabs.list");
      assert.equal(tabs.find((entry) => entry.tabId === tabId)?.active, false, "애니메이션 탭이 계속 활성 상태임");
      await sample("background tab", 5000);
    } finally {
      await request("tabs.activate", { tabId, by: "user" });
      activatedAt = performance.now();
    }
    await sample("after tabs.activate", 3000);
    const firstFrame = context.stream.frames.find(({ time }) => time >= activatedAt);
    rows.at(-1).firstFrameMs = firstFrame ? Math.round(firstFrame.time - activatedAt) : null;

    const { bounds: lairBounds } = await call("Browser.getWindowBounds", { windowId: lair.windowId });
    try {
      if (cover.bounds.windowState !== "normal") {
        await setBounds(cover.windowId, { windowState: "normal" });
      }
      await setBounds(cover.windowId, windowBounds(lairBounds));
      await activate(startup.targetId);
      await sample("occluded", 5000);
    } finally {
      await setBounds(cover.windowId, windowBounds(cover.bounds));
      if (cover.bounds.windowState !== "normal") {
        await setBounds(cover.windowId, { windowState: cover.bounds.windowState });
      }
      await activate(anim.targetId);
    }

    await setBounds(lair.windowId, { windowState: "minimized" });
    await sample("minimized", 5000);
    await request("window.show", { windowId });
    const restored = await sample("restored", 3000);
    assert.ok(restored > 0, "window.show 이후 3초 동안 프레임 미수신");
    return `window.show 이후 프레임 ${restored}개 수신`;
  } finally {
    cdp.close();
  }
}

function measurementsTable(rows) {
  return [
    "| 상태 | screencast | screenshot | stalled (사유) | 평균 FPS |",
    "| --- | ---: | ---: | --- | ---: |",
    ...rows.map(({ state, framesBySource, stalled, fps }) => {
      const reasons = stalled.map(({ reason }) => reason ?? "unknown");
      const stalls = stalled.length ? `${stalled.length} (${reasons.join(", ")})` : "0";
      return `| ${state} | ${framesBySource.screencast} | ${framesBySource.screenshot} | ${stalls} | ${fps.toFixed(2)} |`;
    }),
  ].join("\n");
}

async function main(options) {
  const report = {
    checks: [], measure: null, hello: null, chromeVersion: null, extensionId: null,
    platform: process.platform, headless: Boolean(options.headless),
  };
  const controller = new AbortController();
  const { signal } = controller;
  const context = { signal };
  const interrupt = () => controller.abort(new Error("실행 중단"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const deadline = setTimeout(() => controller.abort(new Error("180초 제한에 도달하기 전에 정리 시작")), 172000);

  let build;
  let chrome;
  let temp;
  let globalManifest;
  let registryKey;
  let socketServer;
  let pages;
  const sockets = new Set();
  const hardTimeout = setTimeout(() => {
    for (const state of [chrome, build]) {
      if (state && !state.finished) state.child.kill("SIGKILL");
    }
    if (registryKey) {
      try {
        unregisterWindowsHost(registryKey);
      } catch (error) {
        console.error(`레지스트리 키 삭제 실패 ${registryKey}: ${errorDetail(error)}`);
      }
    }
    console.error("180초 제한 초과");
    process.exit(1);
  }, 180000);

  function record(name, ok, started, detail) {
    report.checks.push({ name, ok, ms: Math.round(performance.now() - started), detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
  }

  async function check(name, action) {
    signal.throwIfAborted();
    const started = performance.now();
    try {
      record(name, true, started, await action());
    } catch (error) {
      record(name, false, started, errorDetail(signal.aborted ? signal.reason : error));
    }
  }

  let phase = "setup";
  const started = performance.now();
  try {
    const chromePath = options.chrome ?? process.env.CHROME_PATH;
    if (!chromePath) throw new Error(chromeHint);
    const chromeExecutable = resolve(chromePath);
    report.extensionId = extensionId();
    const dist = join(root, "dist");
    if (!existsSync(join(dist, "manifest.json"))) {
      build = startChild(process.execPath, [join(root, "scripts/build.mjs")], "inherit");
      await poll(() => build.finished, 30000, signal, "확장 빌드 제한 시간 초과");
      if (build.error) throw build.error;
      assert.ok(build.code === 0 && existsSync(join(dist, "manifest.json")),
        "확장 빌드 실패. dist/manifest.json이 필요해");
    }

    temp = mkdtempSync(join(tmpdir(), "lair-e2e-"));
    const windows = process.platform === "win32";
    const socketPath = windows ? `\\\\.\\pipe\\lair-e2e-${randomBytes(8).toString("hex")}` : join(temp, "bridge.sock");
    assert.ok(windows || Buffer.byteLength(socketPath) < 100, "Unix 소켓 경로가 너무 길어. TMPDIR을 짧게 지정해");
    const secret = randomBytes(32).toString("hex");
    const { profile, manifest, manifestPath } = registerHost(temp, report.extensionId, socketPath, secret);
    // Downloads from the share page go to the test folder, not the user's Downloads.
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({
      download: { default_directory: join(temp, "downloads"), prompt_for_download: false, directory_upgrade: true },
    }));
    if (windows) {
      registryKey = registerWindowsHost(registryVendor(chromePath, options["host-key"]), manifestPath);
      report.registryKey = registryKey;
    }
    if (process.env.E2E_GLOBAL_HOST === "1") {
      const path = globalHostPath(chromePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, manifest, { flag: "wx" });
      globalManifest = path;
    }

    socketServer = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      new ProtocolPeer(socket, secret, (peer, hello) => {
        context.hellos = (context.hellos ?? 0) + 1;
        if (context.peer && !context.peer.socket.destroyed) return;
        context.peer = peer;
        context.hello = report.hello = hello ?? null;
        report.chromeVersion = hello?.browser?.version ?? null;
      });
    });
    await listen(socketServer, { path: socketPath });
    pages = await startPages();
    context.origin = pages.origin;

    phase = "01 hello";
    chrome = startChild(chromeExecutable, [
      `--user-data-dir=${profile}`, `--load-extension=${dist}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch", "--no-first-run",
      "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic",
      "--remote-debugging-port=0", "--window-size=1100,800",
      ...(options.headless ? ["--headless=new"] : []),
      // Chrome refuses to start as root on Linux without this (CI containers, WSL root shells).
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      ...(options.scale ? [`--force-device-scale-factor=${options.scale}`] : []), "about:blank",
    ], ["ignore", "ignore", "inherit"]);

    const devTools = poll(() => readDevToolsUrl(profile), 20000, signal,
      "DevToolsActivePort에서 브라우저 WebSocket 주소를 읽지 못함")
      .then((url) => ({ url }), (error) => ({ error }));
    await poll(() => {
      if (chrome.error) throw new Error(`${chrome.error.message}. ${chromeHint}`);
      if (chrome.finished) throw new Error(`Chrome 종료 (${chrome.code ?? chrome.signal}). ${chromeHint}`);
      return context.peer;
    }, 20000, signal, `20초 이내 hello 미수신. ${chromeHint}`);

    phase = "run";
    context.devTools = devTools;
    await runChecks(context, check);

    if (options.measure) {
      const rows = [];
      report.measure = { rows, markdown: null };
      if (typeof globalThis.WebSocket !== "function") {
        report.measure.skipped = "전역 WebSocket이 없어 창 상태별 측정을 건너뜀. Node 22 이상 사용";
        console.log(`SKIP measure ${report.measure.skipped}`);
      } else {
        await check("measure", async () => {
          const { url, error } = await devTools;
          if (error) throw error;
          await stopStream(context);
          return measure(context, url, rows);
        });
        report.measure.markdown = measurementsTable(rows);
        console.log(`\n${report.measure.markdown}\n`);
      }
    }
  } catch (error) {
    record(phase, false, started, errorDetail(error));
  } finally {
    controller.abort(new Error("정리 시작"));
    const cleanupStarted = performance.now();
    const errors = [];
    try {
      await stopStream(context);
    } catch (error) {
      errors.push(errorDetail(error));
    }
    await Promise.all([stopChild(chrome), stopChild(build)]);
    for (const socket of sockets) socket.destroy();
    socketServer?.close();
    pages?.server.close();
    pages?.server.closeAllConnections();
    if (registryKey) {
      try {
        unregisterWindowsHost(registryKey);
        registryKey = undefined;
      } catch (error) {
        errors.push(`레지스트리 키 삭제 실패 ${errorDetail(error)}`);
      }
    }
    for (const path of [globalManifest, options["keep-open"] ? undefined : temp]) {
      if (!path) continue;
      try {
        rmSync(path, { recursive: path === temp, force: true, maxRetries: 10, retryDelay: 200 }); // Chrome helpers may still be writing
      } catch (error) {
        errors.push(errorDetail(error));
      }
    }
    if (options["keep-open"] && temp) console.log(`임시 프로필 및 로그: ${temp}`);
    if (errors.length) record("cleanup", false, cleanupStarted, errors.join(" / "));
    clearTimeout(deadline);
    clearTimeout(hardTimeout);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }

  const failed = report.checks.filter(({ ok }) => !ok).length;
  console.log(`${report.checks.length - failed} PASS / ${failed} FAIL`);
  if (options.out) {
    writeFileSync(resolve(options.out), JSON.stringify(report, null, 2) + "\n");
  }
  return failed ? 1 : 0;
}

{
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        chrome: { type: "string" },
        measure: { type: "boolean" },
        headless: { type: "boolean" },
        "host-key": { type: "string" },
        scale: { type: "string" },
        out: { type: "string" },
        "keep-open": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) console.log(usage);
    else process.exitCode = await main(values);
  } catch (error) {
    console.error(errorDetail(error));
    console.error(usage);
    process.exitCode = 1;
  }
}
