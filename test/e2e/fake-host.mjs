import { appendFileSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { encodeFrame, frameReader, FROM_CHROME_LIMIT, TO_CHROME_LIMIT } from "./lib.mjs";

const configPath = process.argv[2];
if (!configPath) process.exit(1);
const logPath = join(dirname(configPath), "fake-host.log");

function log(text) {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
  } catch {
    // Chrome reserves stdout for framed messages even if logging fails.
  }
}

function fail(error) {
  log(error.message);
  process.exit(1);
}

let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
  if (typeof config.socket !== "string" || !/^[0-9a-f]{64}$/.test(config.secret)) {
    throw new Error("Invalid bridge.json");
  }
} catch (error) {
  fail(error);
}

let attempt;
let connection;
let retry;
let app;
let ending = false;
const queuedFrames = [];
let queuedBytes = 0;

function report(status) {
  if (app === status) return;
  app = status;
  process.stdout.write(encodeFrame({ v: 1, type: "evt", method: "bridge.status", params: { app } }));
}

function sendToSocket(socket, frame) {
  if (!socket.write(frame)) process.stdin.pause();
}

function connect() {
  const socket = createConnection(config.socket);
  attempt = socket;
  const fromSocket = frameReader(TO_CHROME_LIMIT, (frame) => {
    if (!ending && !process.stdout.write(frame)) socket.pause();
  });
  socket.on("data", (chunk) => {
    try {
      fromSocket(chunk);
    } catch (error) {
      socket.destroy(error);
    }
  });
  socket.on("connect", () => {
    connection = socket;
    sendToSocket(socket, encodeFrame({ auth: config.secret }));
    report("connected");
    for (const frame of queuedFrames) sendToSocket(socket, frame);
    queuedFrames.length = 0;
    queuedBytes = 0;
  });
  socket.on("drain", () => {
    if (!ending) process.stdin.resume();
  });
  socket.on("error", (error) => log(`Socket: ${error.code ?? error.message}`));
  socket.on("close", () => {
    connection = undefined;
    if (ending) return;
    report("not_running");
    process.stdin.resume();
    retry = setTimeout(connect, 2000);
  });
}

const fromChrome = frameReader(FROM_CHROME_LIMIT, (frame) => {
  if (connection) {
    sendToSocket(connection, frame);
    return;
  }
  // An extension can send hello before the first socket connection completes.
  queuedBytes += frame.length;
  if (queuedBytes > FROM_CHROME_LIMIT + 4) throw new Error("Offline frame queue exceeded its limit");
  queuedFrames.push(frame);
});

process.stdin.on("data", (chunk) => {
  try {
    fromChrome(chunk);
  } catch (error) {
    fail(error);
  }
});
process.stdin.on("end", () => {
  ending = true;
  clearTimeout(retry);
  if (connection) connection.destroySoon();
  else attempt?.destroy();
  process.stdout.end();
});
process.stdin.on("error", fail);
process.stdout.on("drain", () => connection?.resume());
process.stdout.on("error", fail);
connect();
