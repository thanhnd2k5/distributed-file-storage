import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Locate a local Chromium, Chrome, or Edge binary across Windows, macOS, and Linux. */
export function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) {
    candidates.push(process.env.CHROME_PATH);
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const pwDir = path.join(localAppData, "ms-playwright");
  if (fs.existsSync(pwDir)) {
    const dirs = fs
      .readdirSync(pwDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("chromium-"))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      candidates.push(path.join(pwDir, dir, "chrome-win64", "chrome.exe"));
      candidates.push(path.join(pwDir, dir, "chrome-win", "chrome.exe"));
      candidates.push(path.join(pwDir, dir, "chrome-linux", "chrome"));
    }
  }

  candidates.push(
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error(
    "Could not find Chrome/Chromium/Edge binary. Set CHROME_PATH environment variable to your browser executable.",
  );
}

/** Poll the DevTools JSON endpoint until a page target exposes its WebSocket URL. */
export async function waitForWsUrl(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // Browser not ready yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for Chromium DevTools endpoint");
}

/** Minimal Chrome DevTools Protocol client over native WebSocket. */
export class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

/** Launch headless Chromium, run callback with (cdp, userDataDir), then tear down cleanly. */
export async function withHeadlessChrome(prefix, fn, extraArgs = []) {
  const chromePath = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const port = 9229 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      ...extraArgs,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  try {
    const wsUrl = await waitForWsUrl(port);
    const cdp = new CDP(wsUrl);
    try {
      await fn(cdp, userDataDir);
    } finally {
      cdp.close();
    }
  } finally {
    chrome.kill();
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows file-lock cleanup race
      }
    }, 300);
  }
}
