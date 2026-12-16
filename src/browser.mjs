import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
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
import { findInstalledManagedCft } from './onboarding.mjs';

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

const LINUX_UNPACKED_CAPABLE_BINS = [
  { appName: 'Chromium', bins: ['chromium', 'chromium-browser'], supportsUnpackedExtension: true },
  { appName: 'Brave Browser', bins: ['brave-browser', 'brave'], supportsUnpackedExtension: true },
  { appName: 'Microsoft Edge', bins: ['microsoft-edge', 'microsoft-edge-stable'], supportsUnpackedExtension: true },
];

const LINUX_BRANDED_CHROME_BINS = {
  appName: 'Google Chrome',
  bins: ['google-chrome', 'google-chrome-stable'],
  supportsUnpackedExtension: false,
};

const BRANDED_CHROME_WARNING =
  'Branded Google Chrome ignores --load-extension; install Chrome for Testing / Edge / Brave or load extension/ manually via chrome://extensions.';

export function buildChromiumLaunchArgs({
  profileDir,
  extDir,
  supportsUnpackedExtension = true,
  startUrl = 'https://gemini.google.com/app',
} = {}) {
  return [
    `--user-data-dir=${profileDir}`,
    ...(supportsUnpackedExtension ? [`--disable-extensions-except=${extDir}`] : []),
    `--load-extension=${extDir}`,
    '--proxy-bypass-list=127.0.0.1;localhost;<-loopback>',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-fre',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=MacWebContentsOcclusion,WebContentsOcclusion,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
    '--window-size=1280,900',
    startUrl,
  ];
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readProfileSingletonLockPid(profileDir) {
  if (!profileDir) return null;
  try {
    const linkTarget = readlinkSync(join(profileDir, 'SingletonLock'));
    const match = String(linkTarget).match(/-(\d+)$/);
    if (!match) return null;
    const pid = Number(match[1]);
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function isExtensionInstalledInProfile(profileDir) {
  if (!profileDir) return false;
  for (const name of ['Preferences', 'Secure Preferences']) {
    const prefFile = join(profileDir, 'Default', name);
    if (!existsSync(prefFile)) continue;
    try {
      const raw = readFileSync(prefFile, 'utf8');
      if (raw.includes('Gemini Web ACP Bridge') || raw.includes('gemini-web-acp/extension')) {
        return true;
      }
    } catch {}
  }
  return false;
}

function findExecutableInPath(binName, pathEnv = process.env.PATH || '') {
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, binName);
    if (isExecutableFile(candidate)) {
      return resolve(candidate);
    }
  }
  return null;
}

function findPlaywrightChromeForTesting(homeDir, platform = process.platform) {
  const cacheRoots = platform === 'linux'
    ? [join(homeDir, '.cache', 'ms-playwright')]
    : [
        join(homeDir, 'Library', 'Caches', 'ms-playwright'),
        join(homeDir, '.cache', 'ms-playwright'),
      ];
  const candidates = platform === 'linux'
    ? [
        ['chrome-linux', 'chrome'],
        ['chrome-linux64', 'chrome'],
      ]
    : [
        ['chrome-mac-arm64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
        ['chrome-mac', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
      ];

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
      for (const [archDir, relBin] of candidates) {
        const candidate = join(cacheRoot, dirName, archDir, relBin);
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

function detectLinuxChromiumTarget(env, home, preferred) {
  const pathEnv = env.PATH ?? process.env.PATH ?? '';
  const findBranded = () => {
    for (const bin of LINUX_BRANDED_CHROME_BINS.bins) {
      const exe = findExecutableInPath(bin, pathEnv);
      if (exe) {
        return {
          mode: 'exec',
          executable: exe,
          appName: LINUX_BRANDED_CHROME_BINS.appName,
          supportsUnpackedExtension: false,
          extensionLoadWarning: BRANDED_CHROME_WARNING,
        };
      }
    }
    return null;
  };

  if (preferred === 'chrome') {
    const branded = findBranded();
    if (branded) return branded;
  }

  const managedCft = findInstalledManagedCft({ env, platform: 'linux' });
  if (managedCft && isExecutableFile(managedCft.executable)) {
    return {
      mode: 'exec',
      executable: managedCft.executable,
      appName: 'Google Chrome for Testing',
      supportsUnpackedExtension: true,
      extensionLoadWarning: null,
    };
  }

  for (const item of LINUX_UNPACKED_CAPABLE_BINS) {
    for (const bin of item.bins) {
      const exe = findExecutableInPath(bin, pathEnv);
      if (exe) {
        return {
          mode: 'exec',
          executable: exe,
          appName: item.appName,
          supportsUnpackedExtension: true,
          extensionLoadWarning: null,
        };
      }
    }
  }

  const playwrightCft = findPlaywrightChromeForTesting(home, 'linux');
  if (playwrightCft) return playwrightCft;

  return findBranded();
}

export function detectChromiumTarget(env = process.env, { platform = process.platform, appRoots = null } = {}) {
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
  const preferred = (env.GEMINI_WEB_ACP_BROWSER || 'auto').trim().toLowerCase();

  if (platform === 'linux') {
    return detectLinuxChromiumTarget(env, home, preferred);
  }

  const resolvedAppRoots = Array.isArray(appRoots)
    ? appRoots
    : ['/Applications', join(home, 'Applications')];

  if (preferred === 'chrome') {
    for (const root of resolvedAppRoots) {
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

  // 0. Managed Chrome for Testing installed via `gemini-web-acp install-browser`
  const managedCft = findInstalledManagedCft({ env, platform });
  if (managedCft && isExecutableFile(managedCft.executable)) {
    return {
      mode: 'exec',
      executable: managedCft.executable,
      appName: 'Google Chrome for Testing',
      supportsUnpackedExtension: true,
      extensionLoadWarning: null,
    };
  }

  // 1. /Applications & ~/Applications unpacked-capable browsers (CfT, Edge, Brave, Chromium)
  for (const item of UNPACKED_CAPABLE_APPS) {
    for (const root of resolvedAppRoots) {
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
  const playwrightCft = findPlaywrightChromeForTesting(home, platform);
  if (playwrightCft) {
    return playwrightCft;
  }

  // 3. Branded Google Chrome (last resort; requires manual Load unpacked in chrome://extensions)
  for (const root of resolvedAppRoots) {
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

export function matchesManagedBrowserProcessInfo(meta, info, profileDirOverride = null) {
  const profileDir = profileDirOverride || meta?.profileDir;
  if (!profileDir || (profileDirOverride && meta?.profileDir !== profileDirOverride)) {
    return false;
  }
  if (!meta || !Number.isInteger(meta.pid) || meta.pid <= 1 || !info || typeof info.command !== 'string') {
    return false;
  }
  if (Number.isInteger(info.pid) && info.pid !== meta.pid) {
    return false;
  }
  const flag = `--user-data-dir=${profileDir}`;
  const pos = info.command.indexOf(flag);
  const exactProfile = pos >= 0 && (pos === 0 || /\s/.test(info.command[pos - 1])) &&
    (pos + flag.length === info.command.length || /\s/.test(info.command[pos + flag.length]));
  const exactExecutable = typeof meta.executable === 'string' && meta.executable.length > 0 &&
    info.command.startsWith(`${meta.executable} `);
  return Boolean(
    exactExecutable &&
    exactProfile &&
    (!meta.pgid || info.pgid === meta.pgid) &&
    !/\s--type=/.test(info.command),
  );
}

// Based on Krittof/gemini-web-bridge-cli (MIT) mac_proc.py.
// A lock alone does not establish process ownership.
export function verifyManagedBrowserProcess(meta, profileDirOverride = null) {
  const profileDir = profileDirOverride || meta?.profileDir;
  if (!profileDir || (profileDirOverride && meta?.profileDir !== profileDirOverride)) {
    return { alive: false };
  }
  if (meta && Number.isInteger(meta.pid) && meta.pid > 1) {
    const info = inspectProcess(meta.pid);
    if (info && matchesManagedBrowserProcessInfo(meta, info, profileDirOverride)) {
      return { alive: true, ...info };
    }
  }
  // A lock or a partial command match is not sufficient to signal a process.
  return { alive: false };
}

// Recovers ownership when the metadata lost its PID but the profile's SingletonLock names a
// live browser whose executable and exact --user-data-dir both match this managed profile.
// Anything else stays unverified, so stop/relaunch still refuses rather than guess.
export function recoverManagedBrowserProcess(meta, profileDir, { inspect = inspectProcess } = {}) {
  if (!profileDir || typeof meta?.executable !== 'string' || !meta.executable) return { alive: false };
  if (meta.profileDir && meta.profileDir !== profileDir) return { alive: false };
  const pid = readProfileSingletonLockPid(profileDir);
  if (!pid) return { alive: false };
  const info = inspect(pid);
  if (!info) return { alive: false };
  const candidate = { ...meta, pid, pgid: info.pgid };
  if (!matchesManagedBrowserProcessInfo(candidate, info, profileDir)) return { alive: false };
  return { alive: true, ...info, recovered: true };
}

export function resolveMacAppBundlePath(executablePath) {
  if (typeof executablePath !== 'string' || !executablePath) return null;
  const match = executablePath.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/);
  return match ? match[1] : null;
}

export function buildMacOpenBackgroundArgs({ appBundlePath, chromiumArgs = [] } = {}) {
  if (typeof appBundlePath !== 'string' || !appBundlePath) {
    throw new Error('appBundlePath is required.');
  }
  // Use `-g` (do not bring application to foreground / zero focus steal) WITHOUT `-j`:
  // on macOS, `-j` invokes `[NSApp hide:]` (Cmd+H), which forces Chromium's
  // RenderWidgetHostViewMac::Hide() -> Visibility::HIDDEN and freezes Blink BeginMainFrame (rAF=0)
  // even when CalculateNativeWinOcclusion is disabled.
  return ['-g', '-n', '-a', appBundlePath, '--args', ...chromiumArgs];
}

export function unhideManagedBrowserWithoutFocusOnMac(pid) {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 1) return false;
  const script = `tell application "System Events"
    set matchingProcs to (every process whose unix id is ${pid})
    repeat with p in matchingProcs
      if visible of p is false then
        set visible of p to true
      end if
    end repeat
  end tell`;
  const res = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 3_000 });
  return res.status === 0;
}

function waitForManagedBrowserPid(metaSeed, profileDir, maxWaitMs = 4_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const recovered = recoverManagedBrowserProcess(metaSeed, profileDir);
    if (recovered.alive && recovered.pid) {
      return { pid: recovered.pid, pgid: recovered.pgid || null };
    }
    const lockPid = readProfileSingletonLockPid(profileDir);
    if (lockPid) {
      const info = inspectProcess(lockPid);
      if (!info || matchesManagedBrowserProcessInfo({ ...metaSeed, pid: lockPid, pgid: info.pgid }, info, profileDir)) {
        return { pid: lockPid, pgid: info?.pgid || null };
      }
    }
    spawnSync('sleep', ['0.1']);
  }
  return { pid: null, pgid: null };
}

function waitForProfileUnlock(profileDir, maxWaitMs = 4_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!readProfileSingletonLockPid(profileDir)) return true;
    spawnSync('sleep', ['0.15']);
  }
  return !readProfileSingletonLockPid(profileDir);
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

  #resolveTarget() {
    const preferred = (this.env.GEMINI_WEB_ACP_BROWSER || 'auto').trim().toLowerCase();
    const meta = this.readMeta();
    // If the user already unpacked the extension into an existing branded Chrome profile (Option A),
    // stick to that exact browser executable so macOS Keychain Safe Storage cookies stay decryptable!
    if (
      preferred === 'auto' &&
      !this.env.GEMINI_WEB_ACP_BROWSER_BIN &&
      meta?.executable &&
      isExtensionInstalledInProfile(this.profileDir) &&
      (isExecutableFile(meta.executable) || existsSync(meta.executable))
    ) {
      const isBranded = meta.executable.endsWith('/Google Chrome');
      return {
        mode: 'exec',
        executable: meta.executable,
        appName: meta.appName || (isBranded ? BRANDED_CHROME_APP.appName : null),
        supportsUnpackedExtension: !isBranded,
        extensionLoadWarning: null,
      };
    }
    return detectChromiumTarget(this.env);
  }

  focusManagedWindow() {
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta, this.profileDir);
    if (!verified.alive || !verified.pid) {
      return { ok: false, running: false, pid: null };
    }
    if (process.platform === 'darwin') {
      const script = `tell application "System Events"
        set matchingProcs to (every process whose unix id is ${verified.pid})
        repeat with p in matchingProcs
          set visible of p to true
          set frontmost of p to true
        end repeat
      end tell`;
      spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 3_000 });
    }
    return { ok: true, running: true, pid: verified.pid, extensionDir: this.extDir };
  }

  status() {
    const target = this.#resolveTarget();
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta, this.profileDir);
    if (!verified.alive) {
      // Metadata can lose its PID while the managed browser keeps running (for example
      // after a stop recorded by another session). Re-adopt it only with a strict match.
      const recovered = recoverManagedBrowserProcess(meta, this.profileDir);
      if (recovered.alive) this.#persistRecoveredPid(meta, recovered);
      return this.#statusFrom(target, meta, recovered.alive ? recovered : verified);
    }
    return this.#statusFrom(target, meta, verified);
  }

  #persistRecoveredPid(meta, verified) {
    if (!meta) return;
    try {
      writeFileSync(
        this.metaPath,
        `${JSON.stringify({ ...meta, pid: verified.pid, pgid: verified.pgid, recoveredAt: Date.now() }, null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch {}
  }

  #statusFrom(target, meta, verified) {
    const extInstalled = isExtensionInstalledInProfile(this.profileDir);
    const runningExecutable = verified.alive ? (meta?.executable || null) : null;
    const runningBrandedWithoutExt = Boolean(
      verified.alive &&
      runningExecutable &&
      runningExecutable.endsWith('/Google Chrome') &&
      !extInstalled,
    );
    const shouldReplaceWithUnpacked = Boolean(
      runningBrandedWithoutExt &&
      target?.supportsUnpackedExtension &&
      target.executable !== runningExecutable,
    );

    return {
      executable: target?.executable || null,
      appName: target?.appName || null,
      supportsUnpackedExtension: target?.supportsUnpackedExtension ?? null,
      extensionInstalledInProfile: extInstalled,
      extensionLoadWarning: extInstalled ? null : (
        target?.extensionLoadWarning || (runningBrandedWithoutExt ? BRANDED_CHROME_WARNING : null)
      ),
      profileId: this.profileId,
      profileDir: this.profileDir,
      extensionDir: this.extDir,
      running: verified.alive,
      pid: verified.alive ? verified.pid : null,
      runningExecutable,
      shouldReplaceWithUnpacked,
    };
  }

  launch({ hidden = true, restart = false, startUrl = 'https://gemini.google.com/app' } = {}) {
    const current = this.status();
    const procCmd = current.running && current.pid ? (inspectProcess(current.pid)?.command || '') : '';
    const poisonedBrandedFlag = Boolean(
      current.running &&
      current.runningExecutable?.endsWith('/Google Chrome') &&
      procCmd.includes('--disable-extensions-except='),
    );
    const missingAntiOcclusionFlag = Boolean(
      current.running &&
      procCmd &&
      (!procCmd.includes('MacWebContentsOcclusion') || !procCmd.includes('CalculateNativeWinOcclusion')),
    );
    const needsRelaunch = Boolean(
      restart ||
      current.shouldReplaceWithUnpacked ||
      poisonedBrandedFlag ||
      missingAntiOcclusionFlag,
    );

    if (current.running && !needsRelaunch) {
      if (hidden && current.pid) unhideManagedBrowserWithoutFocusOnMac(current.pid);
      else if (!hidden && current.pid) this.focusManagedWindow();
      return { ...current, reused: true };
    }
    if (current.running && needsRelaunch) {
      this.stop({ preserveExecutable: !current.shouldReplaceWithUnpacked });
      waitForProfileUnlock(this.profileDir, 4_000);
    }

    if (readProfileSingletonLockPid(this.profileDir)) {
      throw new WebAcpError('ERR_BROWSER_OWNERSHIP', 'The browser profile is locked by an unverified process. Do not restart it.', 409);
    }

    const target = this.#resolveTarget();
    if (!target) {
      throw new WebAcpError(
        'ERR_BROWSER_NOT_FOUND',
        'No executable Chromium browser found (Chrome for Testing / Edge / Brave / Chrome). Set GEMINI_WEB_ACP_BROWSER_BIN.',
        500,
      );
    }

    mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.metaPath), { recursive: true, mode: 0o700 });

    const args = buildChromiumLaunchArgs({
      profileDir: this.profileDir,
      extDir: this.extDir,
      supportsUnpackedExtension: Boolean(target.supportsUnpackedExtension),
      startUrl,
    });

    const appBundlePath = (hidden && process.platform === 'darwin')
      ? resolveMacAppBundlePath(target.executable)
      : null;
    if (appBundlePath && existsSync(appBundlePath)) {
      const openRes = spawnSync(
        '/usr/bin/open',
        buildMacOpenBackgroundArgs({ appBundlePath, chromiumArgs: args }),
        { encoding: 'utf8', timeout: 8_000 },
      );
      if (openRes.status === 0) {
        const metaSeed = {
          profileDir: this.profileDir,
          executable: target.executable,
          appName: target.appName,
        };
        const discovered = waitForManagedBrowserPid(metaSeed, this.profileDir, 4_000);
        const meta = {
          pid: discovered.pid,
          pgid: discovered.pgid,
          ...metaSeed,
          startedAt: Date.now(),
        };
        writeFileSync(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
        if (discovered.pid) unhideManagedBrowserWithoutFocusOnMac(discovered.pid);
        const latest = this.status();
        return {
          ...latest,
          pid: latest.pid ?? discovered.pid,
          running: latest.running || Boolean(discovered.pid),
          reused: false,
          launchedViaMacOpen: true,
          replacedBrandedChrome: Boolean(current.shouldReplaceWithUnpacked),
        };
      }
    }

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

    return { ...this.status(), pid: child.pid, running: true, reused: false, replacedBrandedChrome: Boolean(current.shouldReplaceWithUnpacked) };
  }

  stop({ preserveExecutable = true } = {}) {
    const meta = this.readMeta();
    const verified = verifyManagedBrowserProcess(meta, this.profileDir);
    if (!verified.alive && readProfileSingletonLockPid(this.profileDir)) {
      throw new WebAcpError('ERR_BROWSER_OWNERSHIP', 'The browser profile is locked by an unverified process. Do not stop it.', 409);
    }
    if (verified.alive && verified.pid) {
      try {
        process.kill(verified.pid, 'SIGTERM');
      } catch {}
      waitForProfileUnlock(this.profileDir, 4_000);
    }
    if (preserveExecutable && meta?.executable) {
      writeFileSync(
        this.metaPath,
        `${JSON.stringify({ ...meta, pid: null, pgid: null, stoppedAt: Date.now() }, null, 2)}\n`,
        { mode: 0o600 },
      );
    } else {
      rmSync(this.metaPath, { force: true });
    }
    return { ok: true, stoppedPid: verified.alive ? verified.pid : null };
  }
}
