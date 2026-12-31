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
        if (this.keepData) frame.data = params.data;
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
      assert.ok(hello.capabilities?.includes("screencast") && ["document", "activate", "ended", "upload", "select", "fields", "field", "values", "readSelector"].every(c => hello.capabilities.includes(c)), "capability 필요");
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
    await check("20b browser zoom meta", () => zoomCheck(context, tab().tabId));
    await check("21 screenshot fallback / stalled", () => stallCheck(context, tab().tabId));
    await check("21b screenshot leaves the page still", () => flashCheck(context, tab().tabId));
    await check("21c full-page screenshot", () => fullPageCheck(context, tab().tabId));
    await check("22 tabs.activate / tabs.activated", () => activateCheck(context, tab().tabId));
    await check("23 documentId / expect", () => documentCheck(context, tab().tabId));
    await check("24 screencast.ended", () => endedCheck(context, tab().tabId));
    await check("25 tabs.activate races", () => raceCheck(context, tab().tabId));
    await check("26 page.type clear / page.upload", () => fillUploadCheck(context, tab().tabId));
    await check("26b page.type value inputs", () => valueInputCheck(context, tab().tabId));
    await check("26c page.read selector", () => readSelectorCheck(context, tab().tabId));
    await check("27 page.read fields / page.select", () => fieldsSelectCheck(context, tab().tabId));
    await check("28 expectField", () => expectFieldCheck(context, tab().tabId));
    await check("29 conversation / opener / dialog / console / downloads", () => conversationCheck(context));
    await check("29b dialog in a new tab's first script", () => earlyDialogCheck(context));
    await check("30 share", () => shareCheck(context));
    await check("30b toolbar badge", () => badgeCheck(context));
    await check("30c tab and page marks", () => markCheck(context));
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

    // confirm opened by a real click (not page.evaluate): the click returns, the dialog shows in tabs.list and
    // page.dialog, the answer reaches the page, and the tab takes screenshots and keys again afterwards.
    await request("page.evaluate", { tabId, expression:
      "const b = Object.assign(document.createElement('button'), { id: 'ask', textContent: 'Ask' }); b.onclick = () => { window.__confirmed = confirm('e2e-confirm'); }; document.body.append(b); 1" });
    const ask = (await request("page.read", { tabId })).elements.find((element) => element.name === "Ask");
    assert.ok(ask?.ref, "Ask 단추 ref 필요");
    // A click in a background (hidden) tab: Chrome holds such input about 5 s and then drops it (PROTOCOL 2.5).
    await request("page.evaluate", { tabId, expression:
      "const p = Object.assign(document.createElement('button'), { textContent: 'Plain' }); p.onclick = () => { window.__plain = 1; }; document.body.append(p); 1" });
    const plainRef = (await request("page.read", { tabId })).elements.find((element) => element.name === "Plain")?.ref;
    // Background tab: input would be lost, so the AI commands refuse with tab_hidden before changing anything.
    const hiddenAt = performance.now();
    const hidden = await rawRequest(context, "page.click", { tabId, ref: plainRef });
    const hiddenMs = Math.round(performance.now() - hiddenAt);
    assert.equal(hidden.error?.code, "tab_hidden", `숨은 탭 page.click: ${hidden.error?.code}`);
    assert.equal(hidden.error?.data?.reason, "hidden", `숨은 탭 reason: ${JSON.stringify(hidden.error?.data)}`);
    assert.equal(hidden.error?.data?.visibility, "hidden");
    for (const [method, params] of [["page.press", { key: "a" }], ["page.type", { text: "x" }], ["page.hover", { ref: plainRef }], ["page.scroll", { dy: 50 }]]) {
      assert.equal((await rawRequest(context, method, { tabId, ...params })).error?.code, "tab_hidden", `숨은 탭 ${method}`);
    }
    assert.ok(hiddenMs < 1000, `tab_hidden 이 ${hiddenMs}ms 걸림`);
    await request("tabs.activate", { tabId });
    await poll(async () => (await request("page.evaluate", { tabId, expression: "document.visibilityState" })).value === "visible", 3000, signal, "활성화 뒤에도 숨은 탭");
    await request("page.click", { tabId, ref: plainRef });
    assert.equal((await request("page.evaluate", { tabId, expression: "window.__plain ?? null" })).value, 1, "활성화 뒤 클릭이 안 감");
    const clickAt = performance.now();
    const clicked = await rawRequest(context, "page.click", { tabId, ref: ask.ref });
    const confirmClickMs = Math.round(performance.now() - clickAt);
    assert.ok(!clicked.error || clicked.error.code === "dialog_open", `confirm 을 연 page.click: ${clicked.error?.code}`);
    const confirmDialog = await poll(() => dialogs.find((d) => d.tabId === tabId && d.message === "e2e-confirm"), 3000, signal, "confirm 대화상자 미수신");
    assert.equal(confirmDialog.type, "confirm");
    assert.equal((await listed(tabId)).dialog?.type, "confirm", "tabs.list 에 열린 confirm 이 없음");
    await assert.rejects(request("page.screenshot", { tabId }), { code: "dialog_open" });
    await request("page.dialog", { tabId, accept: false });
    assert.equal((await request("page.evaluate", { tabId, expression: "window.__confirmed" })).value, false, "confirm 답이 페이지에 안 감");
    assert.equal((await listed(tabId)).dialog, undefined, "닫은 confirm 이 tabs.list 에 남음");
    const afterShot = await request("page.screenshot", { tabId });
    assert.ok(afterShot.data?.length > 100, "confirm 닫은 뒤 page.screenshot 실패");
    await request("page.evaluate", { tabId, expression: "window.__keys = []; addEventListener('keydown', (e) => window.__keys.push(e.key)); 1" });
    await request("page.press", { tabId, key: "a" });
    assert.deepEqual((await request("page.evaluate", { tabId, expression: "window.__keys" })).value, ["a"], "confirm 닫은 뒤 키가 안 감");
    const noDialog = await rawRequest(context, "page.dialog", { tabId, accept: true });
    assert.ok(noDialog.error, "열린 대화상자 없는데 page.dialog 성공");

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
    return `물려받기 ${inherited.conversation}(_blank ${blankMs}ms), 넘긴 탭 transferred, alert·prompt·클릭 confirm(click ${clicked.error?.code ?? "ok"} ${confirmClickMs}ms, 닫은 뒤 찍기·키), 숨은 탭 tab_hidden ${hiddenMs}ms, console ${lines.length}줄, 내려받기 ${download.state}`;
  } finally {
    peer.off("page.dialogOpening", onDialog);
    for (const id of opened) await request("tabs.close", { tabId: id }).catch(() => {});
  }
}

// PROTOCOL 2.4 dialogs of a new tab: a page a Lair tab opens may show a dialog in its first script, before Lair could attach.
async function earlyDialogCheck(context) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const tabs = async () => (await request("tabs.list")).tabs;
  const otherSite = origin.replace("127.0.0.1", "localhost");
  const opened = [];
  const dialogs = [];
  const onDialog = (params) => dialogs.push(params);
  peer.on("page.dialogOpening", onDialog);
  const run = (tabId, expression) => request("page.evaluate", { tabId, expression }, 3000);
  const userTab = async (path, background = true) => {
    const known = new Set((await tabs()).map((t) => t.tabId));
    const { cdp, close } = await browserCdp(context);
    try { await cdp.call("Target.createTarget", { url: origin + path, background }); } finally { close(); }
    const tab = await poll(async () => (await tabs()).find((t) => !known.has(t.tabId) && t.url.includes(path)), 5000, signal, "사용자 탭이 목록에 없음");
    opened.push(tab.tabId);
    return tab.tabId;
  };
  // Runs in the page without the extension, as the page or its user would.
  const byHand = async (page, expression, userGesture = true) => {
    const { cdp, close } = await browserCdp(context);
    try {
      const target = (await cdp.call("Target.getTargets")).targetInfos.find((info) => info.url.includes(page));
      const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      return (await cdp.call("Runtime.evaluate", { expression, userGesture }, sessionId)).result.value;
    } finally { close(); }
  };
  try {
    const { tab } = await request("tabs.open", { url: origin + "/form?lair-parent", conversation: "conv-early" });
    opened.push(tab.tabId);
    const handed = await userTab("/form?handed-parent");
    await request("tab.attach", { tabId: handed, conversation: "conv-early" });
    const open = (url, features = "") => `window.open(${JSON.stringify(url)}, "_blank", ${JSON.stringify(features)}); 1`;
    const cases = [
      ["alert", tab.tabId, open("/early-alert")],
      ["다른 사이트", tab.tabId, open(otherSite + "/early-alert")],
      ["noopener", tab.tabId, open("/early-alert", "noopener")],
      ["작은 창", tab.tabId, open("/early-alert", "width=400,height=300")],
      ["_blank 링크", tab.tabId, `{ const a = Object.assign(document.createElement("a"), { href: "/early-alert", target: "_blank" }); document.body.append(a); a.click(); a.remove(); } 1`],
      ["confirm", tab.tabId, open("/early-confirm")],
      ["넘긴 탭", handed, open("/early-alert")],
    ];
    // Chrome hands a dialog only to a debugger already there, so on a busy machine a new page's first script can beat the
    // attach (PROTOCOL 2.4). Only that shape is opened again: the child inherited from the right parent and attaching it
    // ends with page_blocked. Anything else, the same case twice or a third one in a run fails.
    const missed = [];
    const dialogOf = async (name, parent, expression) => {
      const known = new Set((await tabs()).map((t) => t.tabId));
      dialogs.length = 0;
      await run(parent, expression);
      try {
        return await poll(() => dialogs[0], 10_000, signal, `${name}: 새 창의 page.dialogOpening 미수신`);
      } catch (error) {
        signal.throwIfAborted();
        const child = (await tabs()).find((t) => !known.has(t.tabId));
        if (!child) throw error;
        opened.push(child.tabId);
        assert.deepEqual([child.openerTabId, child.conversation, child.lairOwned], [parent, "conv-early", parent === tab.tabId],
          `${error.message}, 새 창이 대화를 물려받지 않음`);
        const blocked = await rawRequest(context, "tab.attach", { tabId: child.tabId }, 29_000);
        assert.equal(blocked.error?.data?.reason, "page_blocked", `${error.message}: ${JSON.stringify(blocked)}`);
        await request("tabs.close", { tabId: child.tabId });
        const again = missed.includes(name);
        missed.push(name);
        assert.ok(!again && missed.length <= 2, `붙기 전에 뜬 대화상자가 잦음: ${missed.join(", ")}`);
        return null;
      }
    };
    for (const [name, parent, expression] of cases) {
      const dialog = await dialogOf(name, parent, expression) ?? await dialogOf(name, parent, expression);
      opened.push(dialog.tabId);
      const child = await poll(async () => {
        const t = (await tabs()).find((t) => t.tabId === dialog.tabId);
        return t?.attached && t.conversation === "conv-early" && t.lairOwned === (parent === tab.tabId) ? t : null;
      }, 10_000, signal, `${name}: 새 창이 붙은 채 대화·lairOwned 를 물려받지 않음`);
      assert.equal(child.openerTabId, parent, `${name}: openerTabId`);
      assert.equal(child.dialog?.message, dialog.message, `${name}: tabs.list 에 대화상자가 없음`);
      await assert.rejects(request("page.read", { tabId: child.tabId }), { code: "dialog_open" });
      await request("page.dialog", { tabId: child.tabId, accept: name !== "confirm" });
      assert.equal((await run(child.tabId, "window.__answer")).value, name === "confirm" ? "no" : "closed", `${name}: 답이 페이지에 안 감`);
      assert.equal((await run(parent, "1 + 1")).value, 2, `${name}: 원래 탭이 멈춤`);
      assert.ok((await request("page.read", { tabId: child.tabId })).documentId, `${name}: 답한 뒤 page.read 의 documentId`);
      await request("tabs.close", { tabId: child.tabId });
    }

    // A user's own tab opened in the same moment as a Lair tab's child stays the user's: not attached, no conversation.
    const plain = await userTab("/form?plain-parent");
    const known = new Set((await tabs()).map((t) => t.tabId));
    await Promise.all([run(tab.tabId, open("/form?lair-child")), byHand("plain-parent", open("/form?user-child"))]);
    const children = await poll(async () => {
      const now = (await tabs()).filter((t) => !known.has(t.tabId));
      return now.length === 2 && now.every((t) => t.status === "complete") ? now : null;
    }, 5000, signal, "함께 연 두 탭이 목록에 없음");
    opened.push(...children.map((t) => t.tabId));
    await sleep(1300); // past the match window, after which the parent is settled
    const settled = await tabs();
    const of = (text) => settled.find((t) => t.url.includes(text));
    assert.ok(of("lair-child").lairOwned && of("lair-child").attached, "Lair 탭의 자식이 안 붙음");
    const { attached, lairOwned, conversation } = of("user-child");
    assert.deepEqual({ attached, lairOwned, conversation }, { attached: false, lairOwned: false, conversation: undefined }, "사용자 탭의 자식을 붙인 채 둠");

    // A window the browser blocked (no user gesture here) leaves a Page.windowOpen no tab belongs to. The user's next tab is
    // then matched by time alone: it must not be attached, nor its dialog told to Lair.
    dialogs.length = 0;
    const blockPopup = async () => assert.equal(await byHand("lair-parent", `window.open("/form?never") === null`, false), true, "새 창이 막히지 않음");
    await blockPopup();
    const own = await userTab("/form?own");
    await sleep(1500);
    assert.equal((await tabs()).find((t) => t.tabId === own).attached, false, "시간으로만 맞은 사용자 탭을 붙인 채 둠");
    // The second one's server is slow, so its address is not told within the match window.
    for (const [path, features, wait] of [["/secret-alert", "", 1500], ["/late-secret", "noopener", 2500]]) {
      await blockPopup();
      await byHand("plain-parent", open(path, features));
      await sleep(wait);
      const secret = (await tabs()).find((t) => t.url.includes(path));
      opened.push(secret.tabId);
      assert.deepEqual([secret.attached, secret.dialog, dialogs], [false, undefined, []], `${path}: 사용자 탭의 대화상자를 알림`);
      await request("tabs.close", { tabId: secret.tabId });
    }
    // Lair takes the user's tab while the extension is still letting go of it: Lair's attach stays.
    await blockPopup();
    await byHand("plain-parent", open("/busy", "noopener"));
    await sleep(1500);
    const busy = (await tabs()).find((t) => t.url.includes("/busy") || t.pendingUrl?.includes("/busy"));
    opened.push(busy.tabId);
    await request("tab.attach", { tabId: busy.tabId, conversation: "conv-busy" }, 10_000);
    await sleep(500);
    const taken = (await tabs()).find((t) => t.tabId === busy.tabId);
    assert.deepEqual([taken.attached, taken.conversation], [true, "conv-busy"], "Lair 가 붙인 탭을 뗌");
    assert.equal((await run(busy.tabId, "3 + 3")).value, 6);
    await request("tabs.close", { tabId: busy.tabId });

    // With Lair gone nothing new is attached, however many tabs the page opens.
    peer.sendEvt("bridge.status", { app: "not_running" });
    try {
      await byHand("lair-parent", open("/form?away"));
      await sleep(1500);
    } finally { peer.sendEvt("bridge.status", { app: "connected" }); }
    const away = await poll(async () => (await tabs()).find((t) => t.url.includes("away")), 5000, signal, "끊긴 동안 연 탭이 목록에 없음");
    opened.push(away.tabId);
    assert.equal(away.attached, false, "Lair 가 없는데 새 탭을 붙임");

    // A dialog that opened with no debugger there cannot be answered from Lair: the tab is listed and attaching ends
    // with page_blocked instead of hanging.
    // In front, since alert() does not hold a background tab.
    const stuck = await userTab("/early-alert?user", false);
    const blocked = await rawRequest(context, "tab.attach", { tabId: stuck }, 29_000);
    assert.equal(blocked.error?.code, "attach_failed", JSON.stringify(blocked.error));
    assert.equal(blocked.error.data?.reason, "page_blocked", JSON.stringify(blocked.error));
    assert.equal((await tabs()).find((t) => t.tabId === stuck)?.attached, false);
    await request("tabs.close", { tabId: stuck });
    assert.equal((await run(tab.tabId, "2 + 2")).value, 4, "다른 탭이 멈춤");
    return `${cases.map(([name]) => name).join("·")} 전달과 답, 남의 새 탭은 안 붙음, 붙기 전에 뜬 대화상자는 page_blocked${missed.length ? `, 붙기 전에 떠서 다시 연 새 창: ${missed.join("·")}` : ""}`;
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
    peer.shareError = { code: "lair_not_ready", message: "No work folder" };
    const notReady = await share({ kind: "page" });
    peer.shareError = { code: "e2e_unknown_code", message: "?" };
    const unknown = await share({ kind: "page" });
    peer.shareError = null;
    assert.deepEqual(notReady.answer, { ok: false, reason: "not_ready" });
    assert.deepEqual(unknown.answer, { ok: false, reason: "failed" }, "모르는 오류 코드가 일반 실패가 아님");
    const blank = await share({ kind: "link" });
    assert.deepEqual(blank.answer, { ok: false, reason: "empty" });
    // Two shares at once use one temporary attachment; the later one finishing first must not cut the other off.
    const both = await Promise.all([share({ kind: "screenshot" }), share({ kind: "image", srcUrl: origin + "/wide.png" })]);
    assert.deepEqual(both.map((b) => b.answer), [{ ok: true }, { ok: true }], "동시에 보낸 share 가 실패");
    assert.equal(await debuggerOn(), false, "동시 share 뒤 임시 디버거 연결이 남음");

    // The popup's Disconnect on an attached tab: like the debugging bar's Cancel, with tab.detached canceled_by_user.
    await request("tab.attach", { tabId, conversation: "conv-popup" });
    const popupEval = async (expression) => (await cdp.call("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result?.value;
    const stopButton = `[...document.querySelectorAll(".item")].find((i) => i.textContent.includes("Lair Share"))?.querySelector(".stop")`;
    await poll(async () => await popupEval(`!!${stopButton}`), 3000, signal, "팝업에 연결 끊기 단추가 없음").catch(async (error) => {
      const rows = await popupEval(`JSON.stringify({ rows: [...document.querySelectorAll("#tabs > *")].map((r) => r.className + ":" + r.textContent.slice(0, 40)), stops: document.querySelectorAll(".stop").length })`);
      const list = (await request("tabs.list")).tabs.find((t) => t.tabId === tabId);
      throw new Error(`${error.message} ${rows} attached=${list?.attached}`);
    });
    const detached = new Promise((resolve) => {
      const on = (params) => { if (params.tabId === tabId) { peer.off("tab.detached", on); resolve(params); } };
      peer.on("tab.detached", on);
    });
    const badgeOf = async () => (await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true,
      expression: `chrome.action.getBadgeText({ tabId: ${tabId} })` }, sessionId)).result?.value;
    await poll(async () => (await badgeOf()) === "ON", 3000, signal, "팝업 끊기 전 배지가 ON 이 아님");
    await popupEval(`${stopButton}.click(); 1`);
    const event = await Promise.race([detached, new Promise((_, reject) => setTimeout(() => reject(new Error("팝업 끊기 뒤 tab.detached 없음")), 3000))]);
    assert.equal(event.reason, "canceled_by_user");
    const after = (await request("tabs.list")).tabs.find((t) => t.tabId === tabId);
    assert.equal(after?.attached, false, "팝업 끊기 뒤 attached");
    assert.equal(after?.transferred, undefined, "팝업 끊기 뒤 넘김 표시가 남음");
    assert.equal(await debuggerOn(), false, "팝업 끊기 뒤 디버거가 남음");
    await poll(async () => !(await popupEval(`!!${stopButton}`)), 3000, signal, "끊은 뒤에도 팝업에 단추가 남음");
    await poll(async () => (await badgeOf()) === "", 3000, signal, "팝업 끊기 뒤 배지가 남음");
    return `팝업 연결 끊기 canceled_by_user(배지 ON→""), selection ${s.markdown.length}자, image ${width}x${height} ${Math.round(data.length * 0.75 / 1024)}KB, screenshot ${shot.image.width}x${shot.image.height}, old_lair·not_ready·모르는 코드 failed·empty`;
  } finally {
    if (popup) await cdp.call("Target.closeTarget", { targetId: popup }).catch(() => {});
    close();
    await request("tabs.close", { tabId }).catch(() => {});
  }
}

/** An extension page (popup.html) for chrome.* reads; call() evaluates there and awaits a promise. */
async function extensionPage(context) {
  const { cdp, close } = await browserCdp(context);
  const { targetId } = await cdp.call("Target.createTarget", { url: `chrome-extension://${extensionId()}/popup.html`, background: true });
  const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
  await poll(async () => (await cdp.call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId))
    .result?.value === "complete", 5000, context.signal, "확장 페이지가 열리지 않음");
  const call = async (expression) => (await cdp.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
  const badge = (tabId) => call(`chrome.action.getBadgeText(${tabId === undefined ? "{}" : `{ tabId: ${tabId} }`})`);
  /** Waits for the badge of tabId (undefined: the global one) to read text. */
  const badgeIs = async (tabId, text, what) => {
    let last;
    await poll(async () => (last = await badge(tabId)) === text, 3000, context.signal, "").catch(() => {
      throw new Error(`${what}: 배지가 ${JSON.stringify(last)} (기대 ${JSON.stringify(text)})`);
    });
  };
  return { cdp, sessionId, call, badge, badgeIs,
    close: async () => { await cdp.call("Target.closeTarget", { targetId }).catch(() => {}); close(); } };
}

// Observe the page directly, even after detach or while the fake app is offline.
async function markCheck(context) {
  const { peer, origin, signal } = context;
  const page = await extensionPage(context);
  const { call, cdp } = page;
  const url = origin + "/mark";
  const win = await call(`chrome.windows.create({url:"${url}", type:"normal", focused:true})`);
  try {
    const tabId = win.tabs[0].id;
    const request = (method, params = {}) => peer.request(method, { tabId, ...params }, 8000, signal);
    const wait = (fn, detail) => poll(fn, 3500, signal, detail);
    const tab = () => call(`chrome.tabs.get(${tabId})`);
    await wait(async () => (await tab()).status === "complete" && (await tab()).url === url, "시험 탭 로드");
    const targetId = (await cdp.call("Target.getTargets")).targetInfos.find(t => t.url === url).targetId;
    // Outside the extension session, observe briefly and release before the next tab.attach.
    const detachedDom = async expression => {
      const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
      try {
        const result = await cdp.call("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
        assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
        return result.result.value;
      } finally {
        await cdp.call("Target.detachFromTarget", { sessionId });
      }
    };
    const dom = expression => call(`chrome.debugger.sendCommand({tabId:${tabId}},"Runtime.evaluate",
      {expression:${JSON.stringify(expression)},returnByValue:true,awaitPromise:true}).then(r=>r.result.value)`);
    const visible = () => dom('document.querySelector(":root > lair-mark")?.getBoundingClientRect().width > 0');
    const layout = evaluate => evaluate("[document.documentElement.scrollWidth,document.documentElement.scrollHeight,document.querySelector('button').getBoundingClientRect().toJSON()]");
    const group = () => call(`chrome.tabs.get(${tabId}).then(t => t.groupId < 0 ? null : chrome.tabGroups.get(t.groupId))`);
    const extra = () => call(`chrome.tabs.create({windowId:${win.id},active:false,url:"about:blank"}).then(t=>t.id)`);
    const work = ids => call(`chrome.tabs.group({tabIds:${JSON.stringify(ids)},createProperties:{windowId:${win.id}}})
      .then(id=>chrome.tabGroups.update(id,{title:"Work",color:"red"}))`);
    // Plan: a shared user tab keeps its own group and place; only the page shows the mark.
    const place = async () => { const t = await tab(); return [t.index, t.groupId, t.windowId]; };
    const attach = async () => {
      await request("tab.attach");
      await wait(visible, "페이지 표시 없음");
    };
    const detach = async () => {
      await request("tab.detach");
      assert.equal(await detachedDom('document.querySelector("lair-mark") === null'), true);
    };
    const other = await extra();
    const original = await work([other, tabId]);
    const where = await place();
    const before = await layout(detachedDom);
    await attach();
    assert.deepEqual(await place(), where, "사용자 탭은 자리·묶음 그대로");
    assert.equal((await group()).id, original.id);
    assert.deepEqual(await layout(dom), before);
    assert.deepEqual(await dom(`[document.elementFromPoint(0,1).tagName,document.elementFromPoint(innerWidth/2,12).tagName,
      document.querySelector("lair-mark").getAttribute("aria-hidden"), document.querySelector("lair-mark").shadowRoot]`),
      ["MAIN", "MAIN", "true", null]);
    assert.doesNotMatch(await dom("document.body.innerText + document.documentElement.textContent"), /Lair/);
    assert.doesNotMatch((await request("page.read")).text, /Lair/);
    // Effects: the closed shadow root hides its animations from document.getAnimations(), so count what
    // Element.prototype.animate hands out (the mark runs in the main world). A click starts the glow (4 strips)
    // and one ripple; a key only the glow; after the idle time nothing runs or holds.
    await dom(`(() => { const animate = Element.prototype.animate; window.__marks = [];
      Element.prototype.animate = function (...a) { const x = animate.apply(this, a); window.__marks.push(x); return x; }; })()`);
    const effects = () => dom(`[window.__marks.length, window.__marks.filter(a => a.playState === "running" ||
      (a.playState === "finished" && a.effect.getTiming().fill === "forwards")).length]`);
    const { elements } = await request("page.read");
    const button = elements.find(e => e.role === "button" && e.name === "Target").ref;
    await request("page.click", { ref: button });
    let seen;
    await wait(async () => (seen = await effects())[0] === 5, "클릭 뒤 빛 4 + 물결 1").catch(e => { throw new Error(e.message + " " + seen); });
    await wait(async () => (await effects())[1] === 0, "쉰 뒤 애니메이션 남음").catch(async e => {
      throw new Error(e.message + " " + await dom(`JSON.stringify(window.__marks.map(a => [a.playState, a.currentTime | 0,
        a.effect.getTiming().duration, a.effect.getKeyframes().map(k => k.opacity ?? k.transform)]))`));
    });
    assert.equal((await effects())[0], 5 + 4, "빛이 서서히 꺼짐(4)");
    await request("page.press", { key: "Tab" });
    await wait(async () => (await effects())[0] === 5 + 4 + 4, "키 입력 뒤 빛 4");
    for (const fullPage of [false, true]) {
      const shot = await request("page.screenshot", { format: "png", fullPage });
      const pixels = await call(`(async () => {
        const image = await createImageBitmap(await (await fetch("data:image/png;base64,${shot.data}")).blob());
        const w = image.width, h = image.height;
        const c = new OffscreenCanvas(w,h).getContext("2d");
        c.drawImage(image,0,0);
        return [[0,h/2],[w-1,h/2],[w/2,0],[w/2,h-1],[w/2,12*h/${await dom("innerHeight")}],[24,h/2]]
          .map(([x,y])=>Array.from(c.getImageData(x,y,1,1).data));
      })()`);
      assert.deepEqual(pixels, Array(6).fill([96,192,96,255]));
      assert.equal(await visible(), true);
    }
    await wait(async () => (await effects())[1] === 0, "키 입력 뒤 애니메이션 남음");
    assert.equal((await effects())[0], 5 + 4 + 4 + 4, "물결은 클릭 때만");
    // Quick clicks: the glow is made once while lit, and at most one ripple runs.
    const ripples = () => dom(`window.__marks.filter(a => a.playState === "running" && "transform" in a.effect.getKeyframes()[0]).length`);
    let count = (await effects())[0];
    for (let i = 0; i < 3; i++) await request("page.click", { ref: button });
    assert.ok(await ripples() <= 1, "물결은 한 번에 하나");
    const quick = (await effects())[0] - count;
    assert.ok(quick >= 4 + 1 && quick <= 4 + 3, "빠른 클릭: 빛 4 + 물결 1~3, " + quick);
    // Input during the fade-out turns it back from where it is, not from 0.
    const fadingOut = `window.__marks.slice(-4).every(a => a.playState === "running" && Number(a.effect.getKeyframes()[1].opacity) === 0 &&
      a.effect.getComputedTiming().progress > 0.05 && a.effect.getComputedTiming().progress < 0.5)`;
    await poll(() => dom(fadingOut), 4000, signal, "꺼지는 빛");
    count = (await effects())[0];
    await request("page.press", { key: "Tab" });
    await wait(async () => (await effects())[0] === count + 4, "끄는 중 입력 뒤 빛 4");
    const resumed = await dom(`window.__marks.slice(-4).map(a => Number(a.effect.getKeyframes()[0].opacity))`);
    assert.ok(resumed.every(v => v > 0.02 && v < 1), "끄는 중 입력은 지금 값에서 다시 켬, " + resumed);
    await wait(async () => (await effects())[1] === 0, "끄는 중 입력 뒤 애니메이션 남음");
    // Reduced motion: nothing animates; the glow is on while input comes and off after the idle time.
    const cssWidth = await dom("innerWidth");
    const glowPixel = () => call(`chrome.debugger.sendCommand({tabId:${tabId}},"Page.captureScreenshot",{format:"png"})
      .then(async r => { const image = await createImageBitmap(await (await fetch("data:image/png;base64," + r.data)).blob());
        const c = new OffscreenCanvas(image.width, image.height).getContext("2d"); c.drawImage(image, 0, 0);
        return Array.from(c.getImageData(Math.round(12 * image.width / ${cssWidth}), image.height / 2, 1, 1).data); })`);
    const setMotion = value => call(`chrome.debugger.sendCommand({tabId:${tabId}},"Emulation.setEmulatedMedia",
      {features:[{name:"prefers-reduced-motion",value:"${value}"}]})`);
    await setMotion("reduce");
    try {
      count = (await effects())[0];
      await request("page.click", { ref: button });
      await wait(async () => (await glowPixel()).join() !== "96,192,96,255", "동작 줄이기: 빛 켜짐");
      assert.equal((await effects())[0], count, "동작 줄이기: 애니메이션 없음");
      await wait(async () => (await glowPixel()).join() === "96,192,96,255", "동작 줄이기: 쉰 뒤 꺼짐");
      assert.equal((await effects())[0], count, "동작 줄이기: 끌 때도 애니메이션 없음");
    } finally {
      await setMotion("");
    }
    await request("page.navigate", { url: url + "?new", waitUntil: "load" });
    await wait(visible, "새 문서에 표시 없음");
    peer.sendEvt("bridge.status", { app: "not_running" });
    try {
      await wait(async () => await dom('!document.querySelector("lair-mark")'), "연결 끊김 뒤 표시 남음");
    } finally {
      peer.sendEvt("bridge.status", { app: "connected" });
    }
    await wait(visible, "다시 연결 뒤 표시 없음");
    await detach();
    assert.deepEqual(await place(), where, "분리 뒤에도 자리·묶음 그대로");
    assert.equal((await group()).id, original.id);
    // A user tab outside any group stays outside.
    await call(`chrome.tabs.ungroup(${tabId})`);
    const plain = await place();
    await attach();
    assert.deepEqual(await place(), plain);
    await detach();
    assert.deepEqual(await place(), plain);
    // Tabs Lair opens share one blue Lair group in the Lair window.
    const opened = [];
    for (let i = 0; i < 2; i++) opened.push((await request("tabs.open", { url: url + "?lair" + i, background: true })).tab.tabId);
    const lairGroups = await call(`Promise.all(${JSON.stringify(opened)}.map(id=>chrome.tabs.get(id)))
      .then(ts=>Promise.all(ts.map(t=>t.groupId<0?null:chrome.tabGroups.get(t.groupId))))`);
    assert.ok(lairGroups.every(g => g && g.id === lairGroups[0].id && g.title === "Lair" && g.color === "blue"), JSON.stringify(lairGroups));
    // A Lair tab a person takes out of the group stays out: neither window.ensure nor tabs.open groups it again.
    await call(`chrome.tabs.ungroup(${opened[0]})`);
    await request("window.ensure");
    opened.push((await request("tabs.open", { url: url + "?lair2", background: true })).tab.tabId);
    const regrouped = await call(`Promise.all(${JSON.stringify(opened)}.map(id=>chrome.tabs.get(id).then(t=>t.groupId)))`);
    assert.ok(regrouped[0] < 0 && regrouped[2] === lairGroups[0].id, "빼낸 Lair 탭은 다시 안 묶음, " + regrouped);
    for (const id of opened) await request("tabs.close", { tabId: id });
    const measurement = { userTab: where, plain, lairGroup: lairGroups[0].id, regrouped };
    return JSON.stringify(measurement);
  } finally {
    if (win) await call(`chrome.windows.remove(${win.id})`);
    await page.close();
  }
}

// PROTOCOL 3 toolbar badge: an attached tab shows "ON" on its own badge (Vivaldi 8.3 on Windows shows no debugging
// bar), detaching takes it off, attaching again brings it back, and a share's outcome shows over it, then "ON" again.
async function badgeCheck(context) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const otherSite = origin.replace("127.0.0.1", "localhost");
  const { tab } = await request("tabs.open", { url: origin + "/form", background: false });
  const tabId = tab.tabId;
  const { tab: plain } = await request("tabs.open", { url: origin + "/form", background: true });
  const page = await extensionPage(context);
  const { cdp, call, badge, badgeIs } = page;
  let worker;
  try {
    await badgeIs(tabId, "", "붙기 전 Lair 탭");
    await request("tab.attach", { tabId });
    await badgeIs(tabId, "ON", "tab.attach 뒤");
    const title = await call(`chrome.action.getTitle({ tabId: ${tabId} })`);
    assert.equal(title, await call(`chrome.i18n.getMessage("actionTitleAttached")`), "붙은 탭 설명 글");
    assert.equal(await badge(plain.tabId), "", "안 붙은 탭에 배지");
    // Measured, not assumed (CfT 159): a new document clears the tab's own badge, so the extension paints it again.
    await request("page.navigate", { tabId, url: otherSite + "/form", waitUntil: "load" }, 8000);
    const navigated = performance.now();
    await badgeIs(tabId, "ON", "다른 사이트로 이동한 뒤");
    const afterNavigate = `${Math.round(performance.now() - navigated)}ms`;
    assert.equal(await call(`chrome.action.getTitle({ tabId: ${tabId} })`), title, "이동 뒤 설명 글");
    await request("page.navigate", { tabId, url: origin + "/form", waitUntil: "load" }, 8000);
    await badgeIs(tabId, "ON", "같은 사이트로 돌아온 뒤");
    await request("tab.detach", { tabId });
    await badgeIs(tabId, "", "tab.detach 뒤");
    assert.equal(await call(`chrome.action.getTitle({ tabId: ${tabId} })`), await call(`chrome.i18n.getMessage("extName")`), "끊은 뒤 설명 글이 남음");
    await request("page.evaluate", { tabId, expression: "1" });
    await badgeIs(tabId, "ON", "명령으로 다시 붙은 뒤");

    // A share's outcome: the menu and the shortcut call showShare, which CDP cannot press. A conditional breakpoint
    // in the worker's storage listener calls the real showShare in its module scope and never pauses.
    const source = readFileSync(join(root, "dist/background.js"), "utf8").split("\n");
    const line = source.findIndex((text) => /STORE\.attachedTabs in changes/.test(text));
    const name = source.join("\n").match(/function (showShare\d*)\(/)?.[1];
    assert.ok(line >= 0 && name, "background.js 에서 배지 코드를 찾지 못함");
    const target = (await cdp.call("Target.getTargets")).targetInfos
      .find((info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId()}/`));
    assert.ok(target, "확장 서비스 워커 대상을 찾지 못함");
    ({ sessionId: worker } = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true }));
    await cdp.call("Debugger.enable", {}, worker);
    const showShare = async (outcome) => {
      const { breakpointId } = await cdp.call("Debugger.setBreakpointByUrl", { urlRegex: "background\\.js$", lineNumber: line,
        condition: `(${name}(${JSON.stringify(outcome)}), globalThis.e2eBadgeHits = (globalThis.e2eBadgeHits || 0) + 1, false)` }, worker);
      const hits = async () => (await cdp.call("Runtime.evaluate", { expression: "globalThis.e2eBadgeHits || 0", returnByValue: true }, worker)).result.value;
      try {
        const before = await hits();
        await call(`chrome.storage.session.set({ e2eBadge: Math.random() })`);
        await poll(async () => (await hits()) > before, 3000, signal, "배지 중단점이 불리지 않음");
      } finally { await cdp.call("Debugger.removeBreakpoint", { breakpointId }, worker); }
    };
    await showShare("sent");
    await badgeIs(tabId, "OK", "보내기 성공 중 붙은 탭");
    await badgeIs(plain.tabId, "OK", "보내기 성공 중 안 붙은 탭");
    const sentAt = performance.now();
    await poll(async () => (await badge(tabId)) === "ON", 5000, signal, "보내기 성공 표시 뒤 붙은 탭이 ON 으로 안 돌아감");
    const backMs = Math.round(performance.now() - sentAt);
    await badgeIs(plain.tabId, "", "보내기 성공 표시 뒤 안 붙은 탭");
    // A failure stays until the popup shows why: the popup removes STORE.shareFailure when it opens.
    await call(`chrome.storage.session.set({ shareFailure: { reason: "failed", at: Date.now() } })`);
    await showShare("failed");
    await badgeIs(tabId, "!", "보내기 실패 중 붙은 탭");
    await badgeIs(undefined, "!", "보내기 실패 중 전역 배지");
    // Detaching while the failure shows: the tab falls back to the global "!"; attaching again shows the failure too.
    await request("tab.detach", { tabId });
    await badgeIs(tabId, "!", "실패 표시 중 끊은 탭");
    assert.deepEqual(await call(`chrome.action.getBadgeBackgroundColor({ tabId: ${tabId} })`), [217, 48, 37, 255], "끊은 탭 배지 색이 실패 색이 아님");
    await request("page.evaluate", { tabId, expression: "1" });
    await badgeIs(tabId, "!", "실패 표시 중 다시 붙은 탭");
    await call("location.reload(); 1").catch(() => {});
    await poll(async () => (await call("document.readyState").catch(() => "")) === "complete", 5000, signal, "팝업 다시 열기 실패");
    await badgeIs(tabId, "ON", "팝업을 연 뒤 붙은 탭");
    await badgeIs(plain.tabId, "", "팝업을 연 뒤 안 붙은 탭");
    return `ON·설명 글, 이동 뒤 ON(load 뒤 ${afterNavigate}), 끊기 "", 다시 붙기 ON, 보내기 OK ${backMs}ms 뒤 ON, 실패 ! 는 팝업 뒤 ON`;
  } finally {
    if (worker) await cdp.call("Debugger.disable", {}, worker).catch(() => {});
    await call("chrome.storage.session.remove('e2eBadge')").catch(() => {});
    await page.close();
    await request("tabs.close", { tabId: plain.tabId }).catch(() => {});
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
  // PROTOCOL 3: a reload clears every badge; the restored attached tab gets its own again.
  const page = await extensionPage(context);
  try {
    await page.badgeIs(tabId, "ON", "다시 불러온 뒤 되살린 탭");
    // tab.detach before any command only clears the listing; the next command attaches again.
    await request("tab.detach", { tabId });
    assert.equal(find((await request("tabs.list", {})).tabs)?.attached, false, "다시 붙기 전 tab.detach 뒤 attached 가 남음");
    await page.badgeIs(tabId, "", "다시 불러온 뒤 tab.detach");
    assert.equal((await request("page.evaluate", { tabId, expression: "location.host" })).value, new URL(otherSite).host);
    assert.equal(find((await request("tabs.list", {})).tabs)?.attached, true, "명령 뒤 다시 붙지 않음");
    await page.badgeIs(tabId, "ON", "다시 불러온 뒤 명령으로 다시 붙음");
  } finally {
    await page.close();
  }
  await request("page.navigate", { tabId, url: origin + "/form", waitUntil: "load" }, 8000);
  return `sessionId 같음, tabId=${after.tabId} lairOwned·attached 유지, 대상 id 같음(사이트 바뀐 뒤), 배지 ON·끊기·다시 붙기`;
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

// PROTOCOL 2.6: browser zoom (Ctrl+plus) inflates the screencast's DIP sizes while input takes CSS px, so frame meta
// must be divided by the zoom. Lair maps a view point as fraction x meta.deviceWidth; at 150 % an undivided meta sent
// clicks 1.5 times too far (Vivaldi 8.3 Linux, 2026-12-19). Zoom is per tab here so other tabs on the origin keep 100 %.
async function zoomCheck(context, mainTabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const { tab } = await request("tabs.open", { url: origin + "/form", background: false });
  const tabId = tab.tabId;
  const { cdp, close } = await browserCdp(context);
  let stream;
  try {
    const { targetId } = await cdp.call("Target.createTarget", { url: `chrome-extension://${extensionId()}/popup.html`, background: true });
    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
    await poll(async () => (await cdp.call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId))
      .result?.value === "complete", 5000, signal, "확장 페이지가 열리지 않음");
    const setZoom = (zoom) => cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression:
      `chrome.tabs.setZoomSettings(${tabId}, { scope: "per-tab" }).then(() => chrome.tabs.setZoom(${tabId}, ${zoom})).then(() => chrome.tabs.getZoom(${tabId}))` }, sessionId);
    const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
    const lastMeta = async (since) => {
      await poll(() => stream.frames.slice(since).some((frame) => frame.source === "screencast" && frame.meta), 4000, signal, "줌 뒤 screencast 프레임 없음");
      return stream.frames.filter((frame) => frame.meta).at(-1).meta;
    };
    stream = new Screencast(peer, tabId, 0);
    stream.keepSize = true;
    stream.keepData = true;
    await stream.start(signal);
    const before = await lastMeta(0);
    const zoomed = (await setZoom(1.5)).result?.value;
    assert.equal(zoomed, 1.5, "chrome.tabs.setZoom 1.5 가 안 먹음");
    // Frames already in flight still carry the old size; wait for the page to lay out at the new width first.
    await poll(async () => (await evaluate("innerWidth")) < before.deviceWidth - 50, 4000, signal, "줌 뒤 innerWidth 가 줄지 않음");
    const css = await evaluate("[innerWidth, innerHeight]");
    await evaluate("document.body.dataset.tick = String(Date.now()); 1");
    let meta;
    await poll(async () => {
      meta = await lastMeta(stream.frames.length - 1);
      return Math.abs(meta.deviceWidth - css[0]) <= 2;
    }, 4000, signal, "줌 150% 에서 meta.deviceWidth 가 CSS 폭과 다름").catch((error) => {
      error.message += ` ${JSON.stringify({ css, meta })}`;
      throw error;
    });
    assert.ok(Math.abs(meta.deviceHeight - css[1]) <= 2, `meta.deviceHeight ${meta.deviceHeight} 가 CSS 높이 ${css[1]} 과 다름`);
    // A click mapped the way Lair maps a view point lands on the button.
    const { button } = formElements(await request("page.read", { tabId }));
    const point = {
      tabId, button: "left", clickCount: 1,
      x: (button.box.x + button.box.w / 2) / css[0] * meta.deviceWidth,
      y: (button.box.y + button.box.h / 2) / css[1] * meta.deviceHeight,
    };
    peer.sendEvt("input.mouse", { ...point, kind: "down" });
    peer.sendEvt("input.mouse", { ...point, kind: "up" });
    await poll(async () => (await evaluate("document.querySelector('#out').textContent")).startsWith("clicked:"), 2500, signal,
      "줌 150% 에서 meta 로 환산한 클릭이 Go 단추에 닿지 않음");
    // Every frame for a while after the zoom shows the whole view: the meta stays the CSS size and the image keeps the
    // view's device size and shape (a Windows run saw a top-left 2/3 picture, 2026-12-19).
    const fullWidth = stream.frames.filter((frame) => frame.source === "screencast" && frame.jpeg).at(0)?.jpeg.width;
    // A red mark fixed at the view's bottom-right corner must be red at the same place in each picture (decoded in the
    // extension page): a top-left part blown up to the full size keeps the size and shape but loses the mark.
    const mark = await evaluate(`(() => { const m = document.createElement("div"); m.id = "zoom-mark";
      m.style.cssText = "position:fixed;right:24px;bottom:8px;width:48px;height:48px;background:#f00;z-index:2147483647";
      document.body.append(m); const r = m.getBoundingClientRect();
      return [(r.left + r.width / 2) / innerWidth, (r.top + r.height / 2) / innerHeight]; })()`);
    const pixelAt = async (data) => (await cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression:
      `(async () => { const b = await createImageBitmap(await (await fetch("data:image/jpeg;base64,${data}")).blob());
        const c = new OffscreenCanvas(b.width, b.height).getContext("2d"); c.drawImage(b, 0, 0);
        return Array.from(c.getImageData(Math.floor(b.width * ${mark[0]}), Math.floor(b.height * ${mark[1]}), 1, 1).data); })()` }, sessionId)).result?.value;
    const red = (pixel) => pixel && pixel[0] > 180 && pixel[1] < 90 && pixel[2] < 90;
    await sleep(300, undefined, { signal });
    const watchFrom = stream.frames.length;
    for (let i = 0; i < 10; i++) {
      await evaluate("document.querySelector('#out').textContent = 'tick ' + Date.now(); 1"); // a repaint, so frames come
      await sleep(200, undefined, { signal });
    }
    const watched = stream.frames.slice(watchFrom).filter((frame) => frame.meta && frame.jpeg);
    assert.ok(watched.length > 0, "줌 뒤 2초 동안 프레임 없음");
    for (const frame of watched) {
      const { meta: m, jpeg } = frame;
      const shape = Math.abs(jpeg.width / jpeg.height - m.deviceWidth / m.deviceHeight) / (m.deviceWidth / m.deviceHeight);
      assert.ok(Math.abs(m.deviceWidth - css[0]) <= 2 && Math.abs(m.deviceHeight - css[1]) <= 2 && shape < 0.03 &&
        (frame.source !== "screencast" || !fullWidth || jpeg.width >= fullWidth * 0.9),
        `줌 뒤 프레임이 화면 전체가 아님 ${JSON.stringify({ source: frame.source, css, meta: m, jpeg, fullWidth })}`);
    }
    const lastShown = watched.filter((frame) => frame.data).at(-1);
    const framePixel = lastShown && await pixelAt(lastShown.data);
    assert.ok(red(framePixel), `줌 뒤 프레임이 화면 일부만 보임(오른쪽 아래 표지가 없음) ${JSON.stringify({ source: lastShown?.source, mark, pixel: framePixel })}`);
    // A viewport shot asked the way Lair asks it shows the whole view too, not the top-left 1/zoom of it.
    const shot = await request("page.screenshot", { tabId, format: "jpeg", quality: 70, maxWidth: fullWidth ?? 1600 });
    await evaluate(`document.querySelector("#zoom-mark")?.remove(); 1`);
    const shotJpeg = jpegSize(shot.data);
    assert.ok(Math.abs(shotJpeg.width / shotJpeg.height - css[0] / css[1]) / (css[0] / css[1]) < 0.03,
      `줌 뒤 page.screenshot 모양이 화면과 다름 ${JSON.stringify({ shotJpeg, css })}`);
    const pixel = await pixelAt(shot.data);
    assert.ok(red(pixel),
      `줌 뒤 page.screenshot 이 화면 일부만 찍음(오른쪽 아래 표지가 없음) ${JSON.stringify({ shotJpeg, mark, pixel })}`);
    // A stream started on a tab already zoomed reads the zoom at start (chrome.tabs.getZoom), not from onZoomChange.
    await stream.stop();
    stream = new Screencast(peer, tabId, 0);
    stream.keepSize = true;
    await stream.start(signal);
    await evaluate("document.body.dataset.tick = String(Date.now()); 1");
    const restart = await lastMeta(0);
    assert.ok(Math.abs(restart.deviceWidth - css[0]) <= 2 && Math.abs(restart.deviceHeight - css[1]) <= 2,
      `줌된 탭에서 새로 연 스트림 meta 가 CSS 크기와 다름 ${JSON.stringify({ css, restart })}`);
    return JSON.stringify({ before: before.deviceWidth, zoom: zoomed, css, meta: { w: meta.deviceWidth, h: meta.deviceHeight, top: meta.offsetTop },
      restart: restart.deviceWidth, watched: watched.length, image: watched.at(-1).jpeg, fullWidth, shot: shotJpeg });
  } finally {
    await stream?.stop().catch(() => {});
    await request("tabs.close", { tabId }).catch(() => {});
    // Closing the front tab may bring another tab forward; the checks after this one need the main tab in front.
    await request("tabs.activate", { tabId: mainTabId, by: "user" }).catch(() => {});
    close();
  }
}

// PROTOCOL 2.6 stall path on a real renderer, two ways to stop screencast frames:
// - sparse: everyNthFrame 600 on a 60 fps page, so the renderer is healthy but screencast frames are ~10 s apart.
//   On the visible tab that already showed a frame no fallback screenshot may come (a shot on a painted page only
//   repeats it, and with a clip it flashed the page; 2026-12-19). With a tab in front of it (hidden) the fallback
//   must fill in;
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

  const firstShot = (stream, from) => {
    const shot = stream.frames.find(({ source, jpeg, time }) => source === "screenshot" && jpeg && time >= from);
    if (!shot) return {};
    const { jpeg, meta, time } = shot;
    return { firstShotMs: Math.round(time - from), shotJpeg: jpeg,
      shotMeta: { deviceWidth: meta.deviceWidth, deviceHeight: meta.deviceHeight },
      aspectGap: Math.abs(jpeg.width / jpeg.height - meta.deviceWidth / meta.deviceHeight) };
  };

  let stream = await watch("/anim?sparse", { everyNthFrame: 600 });
  const sparseAt = performance.now();
  await sleep(sparseMs, undefined, { signal });
  await stopStream(context);
  out.sparse = { ms: sparseMs, ...phase(stream, sparseAt, Infinity), ...firstShot(stream, sparseAt) };
  const firstFrameAt = stream.frames[0]?.time ?? Infinity;
  out.sparse.shotsAfterFirstFrame = stream.frames.filter(({ source, time }) => source === "screenshot" && time > firstFrameAt).length;

  await request("page.navigate", { tabId, url: origin + "/anim?sparse", waitUntil: "load" }, 8000);
  const { tab: cover } = await request("tabs.open", { url: origin + "/form?cover", background: false });
  try {
    stream = new Screencast(peer, tabId, 0);
    stream.keepSize = true;
    context.stream = stream;
    await stream.start(signal, { everyNthFrame: 600 });
    const hiddenAt = performance.now();
    await sleep(sparseMs, undefined, { signal });
    await stopStream(context);
    out.hidden = { ms: sparseMs, ...phase(stream, hiddenAt, Infinity), ...firstShot(stream, hiddenAt) };
  } finally {
    await request("tabs.close", { tabId: cover.tabId }).catch(() => {});
    await request("tabs.activate", { tabId, by: "user" }).catch(() => {});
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

  const brief = (part) => JSON.stringify({ ...part, shotJpeg: undefined });
  assert.ok(Object.values(out.sparse.frames).reduce((a, b) => a + b, 0) > 0, `보이는 탭에서 프레임이 하나도 없음 ${brief(out.sparse)}`);
  assert.equal(out.sparse.shotsAfterFirstFrame, 0, `보이는 탭이 이미 프레임을 보였는데 대체 스크린샷을 계속 찍음 ${brief(out.sparse)}`);
  assert.equal(out.sparse.stalled.length, 0, "보이는 멀쩡한 탭에서 stalled 를 보냄");
  assert.ok((out.hidden.frames.screenshot ?? 0) >= 2, `가려진(뒤쪽) 탭에서 대체 스크린샷이 이어지지 않음 ${brief(out.hidden)}`);
  for (const [name, part] of [["sparse", out.sparse], ["hidden", out.hidden]]) {
    if (!part.shotJpeg) continue;
    assert.ok(part.shotJpeg.width <= 1280 && part.shotJpeg.height <= 800, `${name} 대체 스크린샷이 기본 한도 1280x800 초과`);
    assert.ok(part.aspectGap < 0.02, `${name} 대체 스크린샷 비율과 meta 비율이 다름 ${brief(part)}`);
  }
  context.hiddenFallback = brief(out.hidden);
  assert.equal(out.busy.stalled.length, 1, `렌더러가 바쁜 동안 stalled 1번이어야 함 ${JSON.stringify(out.busy)}`);
  assert.equal(out.busy.stalled[0].reason, "unknown", "보이는 활성 탭이 멈췄으니 reason 은 unknown");
  assert.ok((out.busy.after.screencast ?? 0) > 0, `풀린 뒤 screencast 프레임 없음 ${JSON.stringify(out.busy)}`);
  return JSON.stringify(out);
}

// page.screenshot while a screencast runs: every screencast frame must show the page as it is. A clip with scale < 1
// (the old viewport shot on high-DPI, or maxWidth below the page width) painted the page shrunk into the top-left for
// a frame, in the tab and in Lair (2026-12-19). maxWidth 400 forces a scaled shot on any screen.
async function flashCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  await request("page.navigate", { tabId, url: origin + "/solid", waitUntil: "load" }, 8000);
  const stream = new Screencast(peer, tabId, 0);
  stream.keepData = true;
  context.stream = stream;
  await stream.start(signal);
  await sleep(500, undefined, { signal });
  const shots = [];
  for (let i = 0; i < 6; i++) {
    const shot = await request("page.screenshot", { tabId, maxWidth: 400 });
    shots.push(jpegSize(shot.data));
    await sleep(150, undefined, { signal });
  }
  await sleep(300, undefined, { signal });
  await stopStream(context);
  const seen = (await request("page.evaluate", { tabId, expression: "__seen.slice(0, 6)" })).value;
  const corners = async (frames) => {
    const out = [];
    for (let i = 0; i < frames.length; i += 10) {
      const list = frames.slice(i, i + 10).map(({ data }) => data);
      const { value } = await request("page.evaluate", { tabId, expression: `__corners(${JSON.stringify(list)})`, awaitPromise: true }, 15000);
      out.push(...value);
    }
    return out.filter((corner) => corner !== "corner");
  };
  const frames = stream.frames.filter(({ source, data }) => source === "screencast" && data);
  assert.ok(frames.length >= 5, `screencast 프레임이 너무 적음 ${frames.length}`);
  const moved = await corners(frames);

  // A still page: whatever frames come (the first screencast frame, fallback screenshots) show the page unmoved.
  await request("page.navigate", { tabId, url: origin + "/solid?still", waitUntil: "load" }, 8000);
  const still = new Screencast(peer, tabId, 0);
  still.keepData = true;
  context.stream = still;
  await still.start(signal);
  await sleep(4000, undefined, { signal });
  await stopStream(context);
  const stillFrames = still.frames.filter(({ data }) => data);
  const stillMoved = await corners(stillFrames);
  const out = { frames: frames.length, moved: moved.length, samples: moved.slice(0, 3), shots: shots.slice(0, 2), seen,
    still: { frames: stillFrames.map(({ source }) => source[0]).join(""), moved: stillMoved.slice(0, 3) } };
  assert.equal(moved.length, 0, `스크린샷 동안 페이지가 줄어든 프레임 ${JSON.stringify(out)}`);
  assert.deepEqual(seen, [], `스크린샷 동안 페이지가 크기·배율 바뀜을 봄 ${JSON.stringify(out)}`);
  assert.equal(stillMoved.length, 0, `멈춘 페이지 프레임에서 페이지가 줄어듦 ${JSON.stringify(out)}`);
  assert.ok(shots.every(({ width }) => width <= 400), `maxWidth 400 을 넘은 스크린샷 ${JSON.stringify(shots)}`);
  return JSON.stringify(out);
}

// page.screenshot fullPage: long pages (past 16384 device px, taken in pieces), a wide page, maxWidth, browser zoom, a
// scrolled page, and a running screencast that must not get the thin-strip frames Chrome draws meanwhile.
async function fullPageCheck(context, mainTabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const { tab } = await request("tabs.open", { url: origin + "/tall", background: false });
  const tabId = tab.tabId;
  const { cdp, close } = await browserCdp(context);
  const evaluate = async (expression, timeout) => (await request("page.evaluate", { tabId, expression, awaitPromise: true }, timeout)).value;
  let stream;
  try {
    const { targetId } = await cdp.call("Target.createTarget", { url: `chrome-extension://${extensionId()}/popup.html`, background: true });
    const { sessionId } = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
    await poll(async () => (await cdp.call("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId))
      .result?.value === "complete", 5000, signal, "확장 페이지가 열리지 않음");
    const setZoom = (zoom) => cdp.call("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression:
      `chrome.tabs.setZoomSettings(${tabId}, { scope: "per-tab" }).then(() => chrome.tabs.setZoom(${tabId}, ${zoom}))` }, sessionId);
    const out = [];
    const base = await evaluate("devicePixelRatio");
    for (const { query, format = "jpeg", maxWidth = 1600, zoom = 1 } of [
      { query: "h=20000", format: "png" }, { query: "h=40000" }, { query: "h=20000", maxWidth: 333 },
      { query: "h=12000", zoom: 1.5 }, { query: "h=2000&wide=20000", maxWidth: 2000 },
    ]) {
      await request("page.navigate", { tabId, url: `${origin}/tall?${query}`, waitUntil: "load" }, 8000);
      await setZoom(zoom);
      await poll(async () => Math.abs(await evaluate("devicePixelRatio") / zoom - base) < 0.01, 4000, signal, "줌이 안 먹음");
      await evaluate("scrollTo(0, 500); 1");
      stream = new Screencast(peer, tabId, 0);
      stream.keepSize = true;
      await stream.start(signal);
      await poll(() => stream.frames.some((frame) => frame.source === "screencast"), 4000, signal, "screencast 프레임 없음");
      await sleep(300, undefined, { signal });
      const usual = stream.frames.at(-1).jpeg;
      const from = stream.frames.length;
      const started = performance.now();
      const shot = await request("page.screenshot", { tabId, fullPage: true, format, maxWidth }, 30000);
      const ms = Math.round(performance.now() - started);
      const seen = await evaluate(`__tall(${JSON.stringify(shot.data)}, "${format}")`, 30000);
      const [pageWidth, pageHeight] = seen.page;
      const fit = Math.min(1, maxWidth / pageWidth);
      const wanted = [Math.floor(pageWidth * fit + 1e-6), Math.floor(pageHeight * fit + 1e-6)];
      const facts = JSON.stringify({ query, zoom, maxWidth, ms, shot: [shot.width, shot.height], wanted, seen });
      assert.deepEqual([shot.width, shot.height], [seen.width, seen.height], `알린 크기와 그림 크기가 다름 ${facts}`);
      assert.ok(Math.abs(seen.width - wanted[0]) <= 1 && Math.abs(seen.height - wanted[1]) <= 1, `그림 크기가 페이지와 다름 ${facts}`);
      assert.deepEqual(seen.bad, [], `띠가 되풀이되거나 어긋남 ${facts}`);
      if (seen.far) assert.ok(seen.far[2] > 200 && seen.far[0] < 60, `넓은 페이지 오른쪽 끝이 없음 ${facts}`);
      assert.equal(await evaluate("scrollY"), 500, `스크롤 위치가 바뀜 ${facts}`);
      // Frames keep coming afterwards, and none is the whole page drawn as a strip.
      const after = stream.frames.length;
      await evaluate("document.body.style.outline = '1px solid red'; 1");
      await poll(() => stream.frames.length > after, 4000, signal, `전체 찍기 뒤 프레임이 안 옴 ${facts}`);
      await sleep(300, undefined, { signal });
      const odd = stream.frames.slice(from).map((frame) => frame.jpeg)
        .filter((jpeg) => Math.abs(jpeg.width / jpeg.height - usual.width / usual.height) > 0.05 * usual.width / usual.height);
      assert.deepEqual(odd.slice(0, 3), [], `전체 찍기 중 모양이 다른 프레임 ${facts} ${JSON.stringify(usual)}`);
      await stream.stop();
      stream = undefined;
      out.push({ query, zoom, ms, image: [shot.width, shot.height] });
    }
    // Overlapping shots of one tab: each comes out whole and the screencast goes on.
    await setZoom(1);
    await request("page.navigate", { tabId, url: `${origin}/tall?h=40000`, waitUntil: "load" }, 8000);
    stream = new Screencast(peer, tabId, 0);
    stream.keepSize = true;
    await stream.start(signal);
    await poll(() => stream.frames.length > 0, 4000, signal, "screencast 프레임 없음");
    await sleep(300, undefined, { signal });
    const shape = () => { const { jpeg } = stream.frames.at(-1); return jpeg.width / jpeg.height; };
    const whole = shape();
    const frameAfter = async (from, detail) => poll(() => stream.frames.length > from, 4000, signal, detail);
    const together = await Promise.all([true, true, false].map((fullPage) =>
      request("page.screenshot", { tabId, fullPage }, 30000)));
    let mark = stream.frames.length;
    for (const shot of together.slice(0, 2)) {
      assert.deepEqual((await evaluate(`__tall(${JSON.stringify(shot.data)}, "jpeg")`, 30000)).bad.slice(0, 3), [],
        "겹쳐 찍은 그림이 섞임");
    }
    await evaluate("document.body.style.outline = '2px solid red'; 1");
    await frameAfter(mark, "겹쳐 찍은 뒤 프레임이 안 옴");
    // A change while the shot runs still reaches Lair.
    await sleep(300, undefined, { signal });
    const during = request("page.screenshot", { tabId, fullPage: true }, 30000);
    await sleep(150, undefined, { signal });
    await evaluate("document.body.style.background = 'lime'; 1");
    await during;
    mark = stream.frames.length;
    await frameAfter(mark, "찍는 중 바뀐 화면이 안 옴");
    // The page moving on mid-shot ends the shot in time, leaves the screencast running and does not spoil the next shot.
    // "In time" goes by one whole shot here (slow machines take seconds) and stays well under the 30 s of a stuck one.
    const alone = performance.now();
    await request("page.screenshot", { tabId, fullPage: true }, 30000);
    const soon = Math.min(25000, 5000 + 2 * (performance.now() - alone));
    const moved = [];
    for (const [fullPage, delay] of [[true, 10], [true, 30], [true, 50], [false, 0], [false, 10], [false, 30]]) {
      const started = performance.now();
      const shoot = () => request("page.screenshot", { tabId, fullPage }, 30000).then((shot) => shot, (error) => error.message);
      const pending = shoot();
      const queued = shoot();
      await sleep(delay, undefined, { signal });
      await request("page.navigate", { tabId, url: `${origin}/tall?h=40000&n=${fullPage}${delay}`, waitUntil: "load" }, 8000);
      const results = [await pending, await queued];
      const ms = Math.round(performance.now() - started);
      const said = results.map((result) => typeof result === "string" ? result : `${result.width}x${result.height}`);
      const facts = JSON.stringify({ fullPage, delay, ms, said });
      assert.ok(ms < soon, `이동 중 찍기가 오래 걸림 ${facts} (제한 ${Math.round(soon)})`);
      const next = await request("page.screenshot", { tabId, fullPage: true }, soon);
      assert.deepEqual((await evaluate(`__tall(${JSON.stringify(next.data)}, "jpeg")`, 30000)).bad.slice(0, 3), [],
        `이동 뒤 찍은 그림이 섞임 ${facts}`);
      mark = stream.frames.length;
      await evaluate("document.body.style.outline = '3px solid blue'; 1");
      await frameAfter(mark, `이동 중 찍은 뒤 프레임이 안 옴 ${facts}`);
      await sleep(2000, undefined, { signal });
      assert.ok(Math.abs(shape() / whole - 1) < 0.05, `띠 프레임이 마지막 화면으로 남음 ${facts}`);
      moved.push({ fullPage, delay, ms });
    }
    await stream.stop();
    stream = undefined;
    out.push({ moved });
    return JSON.stringify(out);
  } finally {
    await stream?.stop().catch(() => {});
    await request("tabs.close", { tabId }).catch(() => {});
    await request("tabs.activate", { tabId: mainTabId, by: "user" }).catch(() => {});
    close();
  }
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
function rawRequest(context, method, params, timeoutMs = 5000) {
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
    const timer = setTimeout(() => finish(undefined, new Error(`${method} timed out`)), timeoutMs);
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

// PROTOCOL 2.5 page.type on date, time, color and range inputs: the value is set and read back, and a value the
// field did not keep (invalid, clamped, put back by the page) is bad_params, not a silent success.
async function valueInputCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  const evaluate = async (expression) => (await request("page.evaluate", { tabId, expression })).value;
  await request("page.navigate", { tabId, url: origin + "/values", waitUntil: "load" }, 8000);
  const { elements } = await request("page.read", { tabId });
  const ref = (name) => {
    const found = elements.find(element => element.name === name);
    assert.ok(found?.ref, `"${name}" ref 필요`);
    return found.ref;
  };
  const value = (id) => evaluate("document.querySelector('#" + id + "').value");
  for (const [name, id, text, want] of [
    ["Time", "time", "2:30 PM", "14:30"], ["Date", "date", "2026/1/5", "2026-01-05"],
    ["Local", "local", "2026-12-19 08:15:00", "2026-12-19T08:15"], ["Color", "color", "#ABC", "#aabbcc"], ["Range", "range", "7.0", "7"],
  ]) {
    await request("page.type", { tabId, ref: ref(name), text, clear: true });
    assert.equal(await value(id), want, `${name}: 넣은 값`);
  }
  // No ref: the focused field.
  await request("page.evaluate", { tabId, expression: "document.querySelector('#time').focus(); 1" });
  await request("page.type", { tabId, text: "09:05" });
  assert.equal(await value("time"), "09:05", "ref 없는 time 칸");
  const events = await evaluate("window.__valueEvents");
  for (const id of ["time", "date", "local", "color", "range"]) {
    assert.ok(events.includes(id + ":input:true") && events.includes(id + ":change:true"), `${id}: input·change 이벤트 ${events}`);
  }
  // A value the browser would empty, clamp or round leaves the field as it was; a page that changes it back is caught
  // on the read back. A disabled or read-only field is refused whatever its type.
  for (const [name, id, text, kept] of [["Time", "time", "soon", "09:05"], ["Range", "range", "42", "7"], ["Range", "range", "6.5", "7"],
    ["Stubborn", "stubborn", "14:30", "01:00"], ["Locked", "locked", "04:00", "03:00"], ["Off", "off", "x", "keep"]]) {
    // clear:true as Lair's fill sends it: a refused value must not have emptied the field first (2026-12-19).
    const failed = await rawRequest(context, "page.type", { tabId, ref: ref(name), text, clear: true });
    assert.equal(failed.error?.code, "bad_params", `${name} "${text}": ${failed.error?.code} ${failed.error?.message}`);
    if (failed.error?.data) assert.equal(failed.error.data.value, kept, `${name}: 오류의 남은 값`);
    assert.equal(await value(id), kept, `${name}: 남은 값`);
  }
  // A refused fill after a good one keeps the good value (Lair fills with clear:true).
  await request("page.type", { tabId, ref: ref("Date"), text: "2026-01-05", clear: true });
  const refused = await rawRequest(context, "page.type", { tabId, ref: ref("Date"), text: "next tuesday", clear: true });
  assert.equal(refused.error?.code, "bad_params", `Date "next tuesday": ${refused.error?.code}`);
  assert.equal(refused.error?.data?.value, "2026-01-05", "Date: 오류의 남은 값");
  assert.equal(await value("date"), "2026-01-05", "거절된 채움이 앞 값을 지움");
  // clear:true with no text still empties a value field.
  await request("page.type", { tabId, ref: ref("Date"), text: "", clear: true });
  assert.equal(await value("date"), "", "clear:true 빈 글은 날짜 칸을 비움");
  // Typing nothing into a value field sets nothing.
  await request("page.type", { tabId, ref: ref("Range"), text: "" });
  assert.equal(await value("range"), "7", "빈 글은 범위 칸을 그대로 둠");
  await request("page.type", { tabId, ref: ref("Text"), text: "bc" });
  assert.equal(await value("text"), "bc", "글 칸은 그대로 insertText");
  return "time·date·datetime-local(초 붙은 값)·color·range 값 넣기와 input·change, ref 없는 초점 칸, 틀린 값·잘릴 값·반올림될 값은 clear:true 여도 안 건드리고 bad_params, 거절 뒤 앞 값 남음, clear 빈 글은 비움, 페이지가 되돌린 값·읽기 전용·꺼진 칸 bad_params, 빈 글 그대로, 글 칸 insertText";
}

// PROTOCOL 2.5 page.read selector: only that element and what is inside it (its shadow roots too), all old refs gone,
// a bad selector bad_params and no match ref_not_found before anything changes.
async function readSelectorCheck(context, tabId) {
  const { peer, origin, signal } = context;
  const request = (method, params, timeoutMs) => peer.request(method, params, timeoutMs, signal);
  await request("page.navigate", { tabId, url: origin + "/values", waitUntil: "load" }, 8000);
  await request("page.evaluate", { tabId, expression: `document.body.insertAdjacentHTML("beforeend",
    '<section id="box"><p>inside words</p><button>In</button><div id="host"></div></section><p>outside words</p><button>Out</button>');
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow in</button>'; 1` });
  const whole = await request("page.read", { tabId });
  const timeRef = whole.elements.find((element) => element.name === "Time")?.ref;
  const outRef = whole.elements.find((element) => element.name === "Out")?.ref;
  assert.ok(timeRef && outRef && whole.text.includes("outside words"), "전체 읽기");
  for (const [selector, code] of [["[", "bad_params"], ["#nope", "ref_not_found"]]) {
    const failed = await rawRequest(context, "page.read", { tabId, selector });
    assert.equal(failed.error?.code, code, `selector ${selector}: ${failed.error?.code}`);
    assert.equal(failed.error?.data?.selector, selector);
  }
  // A refused read leaves the refs as they were.
  await request("page.click", { tabId, ref: timeRef });
  const scoped = await request("page.read", { tabId, selector: "#box" });
  const names = scoped.elements.map((element) => element.name);
  assert.deepEqual(names, ["In", "Shadow in"], `범위 안 요소만: ${names}`);
  assert.ok(scoped.text.includes("inside words") && !scoped.text.includes("outside words"), `범위 글: ${scoped.text.slice(0, 80)}`);
  assert.ok(scoped.documentId, "documentId 필요");
  // Every ref of the whole read is stale now, the low numbers too: none may name an element of the scope.
  const wholeRefs = whole.elements.map((element) => element.ref);
  assert.ok(scoped.elements.every((element) => !wholeRefs.includes(element.ref)), `범위 ref 가 옛 ref 와 겹침: ${scoped.elements.map((e) => e.ref)}`);
  for (const ref of [wholeRefs[0], timeRef, outRef]) {
    const stale = await rawRequest(context, "page.click", { tabId, ref });
    assert.equal(stale.error?.code, "ref_not_found", `옛 ref ${ref}: ${stale.error?.code}`);
  }
  await request("page.click", { tabId, ref: scoped.elements[0].ref });
  return `범위 요소 ${names.length}개(그림자 루트 포함)·범위 글, 틀린 셀렉터 bad_params, 없음 ref_not_found, 옛 ref(e1 포함) 무효`;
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
  const deadline = setTimeout(() => controller.abort(new Error("300초 제한에 도달하기 전에 정리 시작")), 292000);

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
    console.error("300초 제한 초과");
    process.exit(1);
  }, 300000);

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
