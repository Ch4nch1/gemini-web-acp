import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  WebAcpError,
  browserPidMetaPath,
  browserProfileDir,
  extensionDir,
} from './constants.mjs';

const MACOS_BROWSER_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function detectChromiumExecutable(env = process.env) {
  if (env.GEMINI_WEB_ACP_BROWSER_BIN && existsSync(env.GEMINI_WEB_ACP_BROWSER_BIN)) {
    return resolve(env.GEMINI_WEB_ACP_BROWSER_BIN);
  }
  for (const candidate of MACOS_BROWSER_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function inspectProcess(pid) {
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'pid=,pgid=,command='], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const match = res.stdout.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
  if (!match) return null;
  return {
    pid: Number(match[1]),
    pgid: Number(match[2]),
    command: match[3],
  };
}

// Ported from Krittof/gemini-web-bridge-cli (MIT) mac_proc.py:
// Three-proof PID ownership verification (PID alive + PGID match + exact --user-data-dir substring)
// so we NEVER hide or terminate the user's daily browser instance!
export function verifyManagedBrowserProcess(meta) {
  if (!meta || !Number.isInteger(meta.pid) || meta.pid <= 1 || !meta.profileDir) {
    return { alive: false };
  }
  const info = inspectProcess(meta.pid);
  if (!info) return { alive: false };
  if (meta.pgid && info.pgid !== meta.pgid) return { alive: false };
  if (!info.command.includes(`--user-data-dir=${meta.profileDir}`)) {
    return { alive: false };
  }
  return { alive: true, ...info };
}

export function hideManagedBrowserOnMac(pid) {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 1) return false;
  const script = `tell application "System Events"
    set matchingProcs to (every process whose unix id is ${pid})
    repeat with p in matchingProcs
      set visible of p to false
    end repeat
  end tell`;
  const res = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 3_000 });
  return res.status === 0;
}

export class ManagedBrowserController {
  constructor({
    profileId = 'default',
    extDir = extensionDir(),
    env = process.env,
  } = {}) {
    this.profileId = profileId;
    this.profileDir = browserProfileDir(profileId, env);
    this.metaPath = browserPidMetaPath(profileId, env);
    this.extDir = resolve(extDir);
    this.env = env;
  }

  readMeta() {
    if (!existsSync(this.metaPath)) return null;
    try {
      return JSON.parse(readFileSync(this.metaPath, 'utf8'));
    } catch {
      return null;
    }
  }

  status() {
    const executable = detectChromiumExecutable(this.env);
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta);
    return {
      executable,
      profileId: this.profileId,
      profileDir: this.profileDir,
      extensionDir: this.extDir,
      running: verified.alive,
      pid: verified.alive ? verified.pid : null,
    };
  }

  launch({ hidden = true, startUrl = 'https://gemini.google.com/app' } = {}) {
    const current = this.status();
    if (current.running) {
      if (hidden) hideManagedBrowserOnMac(current.pid);
      return { ...current, reused: true };
    }
    if (!current.executable) {
      throw new WebAcpError(
        'ERR_BROWSER_NOT_FOUND',
        'No Chromium browser found under /Applications (Chrome / Brave / Edge). Set GEMINI_WEB_ACP_BROWSER_BIN.',
        500,
      );
    }

    mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.metaPath), { recursive: true, mode: 0o700 });

    const args = [
      `--user-data-dir=${this.profileDir}`,
      `--disable-extensions-except=${this.extDir}`,
      `--load-extension=${this.extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1100,820',
      startUrl,
    ];

    const child = spawn(current.executable, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    const procInfo = inspectProcess(child.pid);
    const meta = {
      pid: child.pid,
      pgid: procInfo?.pgid || null,
      profileDir: this.profileDir,
      executable: current.executable,
      startedAt: Date.now(),
    };
    writeFileSync(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });

    if (hidden) {
      setTimeout(() => hideManagedBrowserOnMac(child.pid), 1_200).unref?.();
    }
    return { ...this.status(), pid: child.pid, running: true, reused: false };
  }

  stop() {
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta);
    if (verified.alive) {
      try {
        process.kill(verified.pid, 'SIGTERM');
      } catch {}
    }
    rmSync(this.metaPath, { force: true });
    return { ok: true, stoppedPid: verified.alive ? verified.pid : null };
  }
}
