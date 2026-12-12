import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  WebAcpError,
  browserPidMetaPath,
  browserProfileDir,
  extensionDir,
  realUserHomeDir,
} from './constants.mjs';

const UNPACKED_CAPABLE_APPS = [
  {
    appName: 'Google Chrome for Testing',
    relExec: 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    supportsUnpackedExtension: true,
  },
  {
    appName: 'Microsoft Edge',
    relExec: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    supportsUnpackedExtension: true,
  },
  {
    appName: 'Brave Browser',
    relExec: 'Brave Browser.app/Contents/MacOS/Brave Browser',
    supportsUnpackedExtension: true,
  },
  {
    appName: 'Chromium',
    relExec: 'Chromium.app/Contents/MacOS/Chromium',
    supportsUnpackedExtension: true,
  },
];

const BRANDED_CHROME_APP = {
  appName: 'Google Chrome',
  relExec: 'Google Chrome.app/Contents/MacOS/Google Chrome',
  supportsUnpackedExtension: false,
};

const BRANDED_CHROME_WARNING =
  'Branded Google Chrome ignores --load-extension; install Chrome for Testing / Edge / Brave or load extension/ manually via chrome://extensions.';

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findPlaywrightChromeForTesting(homeDir) {
  const cacheRoots = [
    join(homeDir, 'Library', 'Caches', 'ms-playwright'),
    join(homeDir, '.cache', 'ms-playwright'),
  ];
  const archDirs = ['chrome-mac-arm64', 'chrome-mac'];

  for (const cacheRoot of cacheRoots) {
    let entries = [];
    try {
      entries = readdirSync(cacheRoot);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((name) => name.startsWith('chromium-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

    for (const dirName of chromiumDirs) {
      for (const archDir of archDirs) {
        const candidate = join(
          cacheRoot,
          dirName,
          archDir,
          'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        );
        if (isExecutableFile(candidate)) {
          return {
            mode: 'exec',
            executable: candidate,
            appName: 'Google Chrome for Testing',
            supportsUnpackedExtension: true,
            extensionLoadWarning: null,
          };
        }
      }
    }
  }
  return null;
}

export function detectChromiumTarget(env = process.env) {
  if (env.GEMINI_WEB_ACP_BROWSER_BIN && existsSync(env.GEMINI_WEB_ACP_BROWSER_BIN)) {
    const exe = resolve(env.GEMINI_WEB_ACP_BROWSER_BIN);
    return {
      mode: 'exec',
      executable: exe,
      appName: null,
      supportsUnpackedExtension: true,
      extensionLoadWarning: null,
    };
  }

  const home = realUserHomeDir();
  const appRoots = ['/Applications', join(home, 'Applications')];
  const preferred = (env.GEMINI_WEB_ACP_BROWSER || 'auto').trim().toLowerCase();

  if (preferred === 'chrome') {
    for (const root of appRoots) {
      const candidate = join(root, BRANDED_CHROME_APP.relExec);
      if (isExecutableFile(candidate) || existsSync(candidate)) {
        return {
          mode: 'exec',
          executable: candidate,
          appName: BRANDED_CHROME_APP.appName,
          supportsUnpackedExtension: false,
          extensionLoadWarning: BRANDED_CHROME_WARNING,
        };
      }
    }
  }

  // 1. /Applications & ~/Applications unpacked-capable browsers (CfT, Edge, Brave, Chromium)
  for (const item of UNPACKED_CAPABLE_APPS) {
    for (const root of appRoots) {
      const candidate = join(root, item.relExec);
      if (isExecutableFile(candidate)) {
        return {
          mode: 'exec',
          executable: candidate,
          appName: item.appName,
          supportsUnpackedExtension: true,
          extensionLoadWarning: null,
        };
      }
    }
  }

  // 2. Playwright cached Google Chrome for Testing
  const playwrightCft = findPlaywrightChromeForTesting(home);
  if (playwrightCft) {
    return playwrightCft;
  }

  // 3. Branded Google Chrome (last resort; requires manual Load unpacked in chrome://extensions)
  for (const root of appRoots) {
    const candidate = join(root, BRANDED_CHROME_APP.relExec);
    if (isExecutableFile(candidate)) {
      return {
        mode: 'exec',
        executable: candidate,
        appName: BRANDED_CHROME_APP.appName,
        supportsUnpackedExtension: false,
        extensionLoadWarning: BRANDED_CHROME_WARNING,
      };
    }
  }

  return null;
}

export function detectChromiumExecutable(env = process.env) {
  return detectChromiumTarget(env)?.executable || null;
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

function findPidByProfileDir(profileDir) {
  const res = spawnSync('pgrep', ['-f', `--user-data-dir=${profileDir}`], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const pids = res.stdout
    .trim()
    .split(/\r?\n/)
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
  return pids[0] || null;
}

// Ported from Krittof/gemini-web-bridge-cli (MIT) mac_proc.py:
// Three-proof PID ownership verification (PID alive + PGID match + exact --user-data-dir substring)
// so we NEVER hide or terminate the user's daily browser instance!
export function verifyManagedBrowserProcess(meta) {
  if (!meta || !meta.profileDir) {
    return { alive: false };
  }
  if (Number.isInteger(meta.pid) && meta.pid > 1) {
    const info = inspectProcess(meta.pid);
    if (info) {
      if ((!meta.pgid || info.pgid === meta.pgid) && info.command.includes(`--user-data-dir=${meta.profileDir}`)) {
        return { alive: true, ...info };
      }
    }
  }
  const pgrepPid = findPidByProfileDir(meta.profileDir);
  if (pgrepPid) {
    return { alive: true, pid: pgrepPid, pgid: null, command: `--user-data-dir=${meta.profileDir}` };
  }
  return { alive: false };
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
    const target = detectChromiumTarget(this.env);
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta);
    return {
      executable: target?.executable || null,
      appName: target?.appName || null,
      supportsUnpackedExtension: target?.supportsUnpackedExtension ?? null,
      extensionLoadWarning: target?.extensionLoadWarning || null,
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
      if (hidden && current.pid) hideManagedBrowserOnMac(current.pid);
      return { ...current, reused: true };
    }
    const target = detectChromiumTarget(this.env);
    if (!target) {
      throw new WebAcpError(
        'ERR_BROWSER_NOT_FOUND',
        'No executable Chromium browser found (Chrome for Testing / Edge / Brave / Chrome). Set GEMINI_WEB_ACP_BROWSER_BIN.',
        500,
      );
    }

    mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.metaPath), { recursive: true, mode: 0o700 });

    const args = [
      `--user-data-dir=${this.profileDir}`,
      ...(target.supportsUnpackedExtension ? [`--disable-extensions-except=${this.extDir}`] : []),
      `--load-extension=${this.extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-fre',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1280,900',
      startUrl,
    ];

    const child = spawn(target.executable, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    const procInfo = inspectProcess(child.pid);
    const meta = {
      pid: child.pid,
      pgid: procInfo?.pgid || null,
      profileDir: this.profileDir,
      executable: target.executable,
      appName: target.appName,
      startedAt: Date.now(),
    };
    writeFileSync(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });

    if (hidden && child.pid) {
      setTimeout(() => hideManagedBrowserOnMac(child.pid), 1_200).unref?.();
    }
    return { ...this.status(), pid: child.pid, running: true, reused: false };
  }

  stop() {
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta);
    if (verified.alive && verified.pid) {
      try {
        process.kill(verified.pid, 'SIGTERM');
      } catch {}
    }
    rmSync(this.metaPath, { force: true });
    return { ok: true, stoppedPid: verified.alive ? verified.pid : null };
  }
}
