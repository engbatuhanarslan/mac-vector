#!/usr/bin/env node
// Drive the real window of a MacVector app and check what its user sees.
//
// Usage: node scripts/check_app_ui.mjs OUTPUT_DIR APP [ARGUMENT...]
// Needs a display (Xvfb is enough) and Node 22. Uses the virtual bus and the built-in simulator only.
//
// The test connects to Chromium's debugging port, which it asks for on the command line. The page's
// own requests get the API token from Electron, so this script never sees or handles it.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const [outputDir, appPath, ...appArgs] = process.argv.slice(2);
if (!appPath) throw new Error('Usage: check_app_ui.mjs OUTPUT_DIR APP [ARGUMENT...]');
fs.mkdirSync(outputDir, { recursive: true });

const MAC = process.platform === 'darwin';
const PLATFORM = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const MODIFIER = MAC ? 4 : 2; // Meta or Control, as Input.dispatchKeyEvent counts them.
const SHORTCUT_TABS = {
  1: 'trace', 2: 'graphics', 3: 'split_trace_graphics', 4: 'candb', 5: 'transmit',
  6: 'dashboard', 7: 'scripts', 8: 'ets2', 9: 'recording_review',
};
const CLICK_TABS = ['vss', 'statistics', 'bus-config'];
// Words that must not reach a Linux or Windows user.
const MAC_ONLY = /[⌘⌥⇧]|\bCmd\b|\bmacOS\b|\bMac\b|MacCAN|PCBUSB|\bbrew |\bFinder\b|\.dylib|\/dev\/cu\./g;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const passed = [];
const failures = [];

function check(condition, message, detail = '') {
  const line = `${condition ? 'ok' : 'FAILED'}: ${message}${detail ? ` (${detail})` : ''}`;
  console.log(line);
  (condition ? passed : failures).push(line);
  return Boolean(condition);
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(what, probe, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`no ${what} after ${seconds} s${last ? `: ${last.message}` : ''}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('debugging socket failed')), { once: true });
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    setTimeout(() => reject(new Error(`${method} did not answer`)), 30000).unref();
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const port = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'macvector-ui-'));
const app = spawn(appPath, [...appArgs, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  stdio: 'inherit',
});
let send;

const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};
const api = (route) => evaluate(`fetch(${JSON.stringify(route)}).then(async (r) => {
  if (!r.ok) throw new Error(${JSON.stringify(route)} + ' answered ' + r.status);
  return r.json();
})`);
const exists = (selector) => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);

async function click(selector) {
  await until(`enabled ${selector}`, () => evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.disabled) return false;
    element.click();
    return true;
  })()`));
}

async function shortcut(key) {
  const digit = /\d/.test(key);
  const event = {
    modifiers: MODIFIER,
    key,
    code: digit ? `Digit${key}` : `Key${key.toUpperCase()}`,
    windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
  };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

// React keeps its own copy of a field's value, so the native setter and an event are both needed.
const choose = (selector, value, eventName) => evaluate(`(() => {
  const element = document.querySelector(${JSON.stringify(selector)});
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)});
  element.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
})()`);

async function screenshot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outputDir, `${name}.png`), Buffer.from(data, 'base64'));
}

// Everything the page says: its text, tooltips, labels and placeholders.
const pageWords = () => evaluate(`[
  document.body.innerText,
  ...[...document.querySelectorAll('[title], [aria-label], [placeholder], option')].flatMap((element) =>
    ['title', 'aria-label', 'placeholder'].map((name) => element.getAttribute(name))
      .concat(element.tagName === 'OPTION' ? element.textContent : null)),
].filter(Boolean).join('\\n')`);

let reasons = {};
const macWords = new Map();

async function checkWords(view) {
  if (MAC) return;
  let words = await pageWords();
  // The two reasons name macOS on purpose.
  for (const reason of Object.values(reasons)) words = words.split(reason).join('');
  for (const line of words.split('\n')) {
    if (line.match(MAC_ONLY)) macWords.set(line.trim(), view);
  }
}

async function openTab(tab) {
  const digit = Object.keys(SHORTCUT_TABS).find((key) => SHORTCUT_TABS[key] === tab);
  if (digit) await shortcut(digit);
  else await click(`#tab-${tab}`);
  await sleep(700);
}

async function checkGated(moment) {
  for (const [feature, tab, button, notice] of [
    ['scripts', 'scripts', '#btn-script-run', '#script-platform-unavailable-notice'],
    ['ets2', 'ets2', '#btn-ets2-start', '#ets2-platform-unavailable-notice'],
  ]) {
    await openTab(tab);
    await until(button, () => exists(button));
    const disabled = await evaluate(`document.querySelector('${button}').disabled`);
    if (MAC) {
      check(!disabled && !(await exists(notice)), `${feature} is available, ${moment}`);
    } else {
      const shown = await text(notice);
      check(shown.includes(reasons[feature]), `${feature} shows why it is unavailable, ${moment}`, shown.replace(/\s+/g, ' '));
      check(disabled, `${button} is disabled, ${moment}`);
    }
    await checkWords(`${tab}, ${moment}`);
    await screenshot(`${tab}-${moment.replace(/\s+/g, '-')}`);
  }
}

async function press(key, code, text) {
  const event = { key, code: key, windowsVirtualKeyCode: code };
  await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', text, ...event });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

// Up to 1180 px wide, the sidebar and the status rail open over the workspace. Neither may move or
// shrink it. The page is resized through the debugger, so this does not depend on the display.
async function checkPanels() {
  const layout = () => evaluate(`(() => {
    const box = (selector) => {
      const { left, top, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [left, top, width, height].map(Math.round);
    };
    const main = document.querySelector('.workspace-main');
    return {
      workspace: box('.pulse-center'),
      content: box('.workspace-main'),
      words: main.innerText.trim().length,
      sidebar: box('.pulse-sidebar'),
      rail: box('.pulse-rail'),
      backdrop: Boolean(document.querySelector('.pulse-drawer-backdrop')),
    };
  })()`);
  const isOpen = (panel) => evaluate(
    `document.querySelector('.pulse-shell').classList.contains('${panel}-overlay-open')`);
  const resize = async (width, height) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await until(`${width} px page`, () => evaluate(`window.innerWidth === ${width}`));
    await sleep(500);
  };

  await openTab('trace');
  for (const [width, height] of [[1024, 680], [1180, 680]]) {
    const size = `${width}x${height}`;
    await resize(width, height);
    const closed = await layout();
    check(closed.workspace[2] >= width - 60 && closed.words > 0, `the workspace fills the window at ${size}`,
      `${closed.workspace[2]} px`);
    await screenshot(`panels-closed-${size}`);

    for (const [panel, toggle] of [['sidebar', '#btn-toggle-sidebar'], ['rail', '#btn-toggle-rail']]) {
      // Open with the keyboard, so the browser also shows the focus.
      const open = async () => {
        await evaluate(`document.querySelector('${toggle}').focus()`);
        await press('Enter', 13, '\r');
        await until(`open ${panel}`, () => isOpen(panel), 5);
        await sleep(300);
      };
      const closes = async (how) => check(
        await until('closed panel', async () => !(await isOpen(panel)), 5).catch(() => false),
        `${how} closes the ${panel} at ${size}`);

      await open();
      const opened = await layout();
      check(
        String(opened.workspace) === String(closed.workspace) && String(opened.content) === String(closed.content)
          && opened.words > 0,
        `the workspace keeps its place with the ${panel} open at ${size}`,
        `${closed.workspace[2]} px closed, ${opened.workspace[2]} px open`,
      );
      const [left, , panelWidth] = opened[panel];
      check(opened.backdrop && panelWidth > 200 && (panel === 'sidebar' ? left === 0 : left + panelWidth === width),
        `the ${panel} lies over the workspace at ${size}`, `${panelWidth} px`);
      await screenshot(`${panel}-open-${size}`);

      await press('Escape', 27);
      await closes('Escape');
      const focus = await evaluate(`(() => {
        const element = document.activeElement;
        const { outlineStyle, outlineWidth } = getComputedStyle(element);
        return { kept: element.matches('${toggle}:focus-visible'), outline: outlineStyle + ' ' + outlineWidth };
      })()`);
      check(focus.kept && !/^none| 0px$/.test(focus.outline), `the focus stays visible after the ${panel} closes at ${size}`,
        focus.outline);

      await open();
      const point = { x: width / 2, y: height / 2, button: 'left', clickCount: 1 };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
      await closes('a click beside it');
    }
  }

  await resize(1181, 680);
  const wide = await layout();
  check(!wide.backdrop && wide.workspace[0] === wide.sidebar[2] && wide.workspace[2] === 1181 - wide.sidebar[2] - wide.rail[2],
    'the panels stand beside the workspace at 1181x680',
    `${wide.sidebar[2]} + ${wide.workspace[2]} + ${wide.rail[2]} px`);
  await screenshot('panels-1181x680');
  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(500);
}

async function main() {
  const page = await until('workspace page', async () => {
    if (app.exitCode !== null || app.signalCode) throw new Error(`the app ended (${app.signalCode ?? app.exitCode})`);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.find((target) => target.type === 'page' && target.url.startsWith('http://127.0.0.1:'));
  }, 90);
  send = await connect(page.webSocketDebuggerUrl);
  await until('workspace', () => exists('[data-macvector-workspace="ready"]'), 60);

  const health = await api('/api/health');
  const capabilities = health.platform_capabilities;
  check(capabilities?.platform === PLATFORM, 'the page receives the platform from the engine', capabilities?.platform);
  reasons = { scripts: capabilities.scripts.reason, ets2: capabilities.ets2.reason };
  const configs = Object.values((await api('/api/channels')).configs).filter((config) => config.enabled);
  const virtual = configs.length > 0 && configs.every((config) => config.interface === 'virtual');
  // Nothing below may run on real hardware.
  if (!check(virtual, 'only virtual channels are enabled')) return;

  // A small screen starts with the sidebar folded. Open it for the shortcut labels, then close it.
  const folded = await exists('#btn-toggle-sidebar[aria-expanded="false"]');
  if (folded) await click('#btn-toggle-sidebar');
  const label = MAC ? '⌘R' : 'Ctrl+R';
  await until(`${label} in the window`, async () => (await text('body')).includes(label));
  check(true, `shortcuts read ${label}`);
  const workspace = () => evaluate('Math.round(document.querySelector(".pulse-center").getBoundingClientRect().width)');
  await sleep(700);
  await screenshot('start');
  captureDesktop();
  if (folded) {
    await click('#btn-toggle-sidebar');
    await sleep(700);
    await screenshot('start-sidebar-closed');
  }
  const size = await evaluate('[window.innerWidth, window.innerHeight]');
  const width = await workspace();
  check(size[0] >= 800 && size[1] >= 500 && width >= 500, 'the window renders',
    `${size[0]}x${size[1]}, workspace ${width} px wide`);
  await checkPanels();

  for (const tab of [...Object.values(SHORTCUT_TABS), ...CLICK_TABS]) {
    await openTab(tab);
    await checkWords(`${tab}, stopped`);
    await screenshot(`${tab}-stopped`);
  }
  await checkGated('before measurement');

  await openTab('trace');
  await shortcut('r');
  await until('running measurement', async () => (await api('/api/health')).running);
  check(true, `${label} starts the measurement`);

  // Decoding: the engine gives the signals, and the window shows the names from both sample DBCs.
  const names = {};
  for (const id of ['dbc_powertrain_ev', 'dbc_j1939_heavy_duty']) {
    names[id] = (await api(`/api/dbc/${id}`)).messages.map((message) => message.name);
  }
  // A Trace row names its message when it is expanded, as a user does with a double click.
  const titles = () => evaluate(`(async () => {
    const found = new Set();
    const twice = async (row) => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    for (const row of [...document.querySelectorAll('.trace-data-row')]) {
      if (!row.isConnected) continue;
      await twice(row);
      for (const title of document.querySelectorAll('.expanded-signals-msg-title')) found.add(title.innerText.trim());
      if (document.querySelector('.trace-expanded-row')) await twice(row);
    }
    return [...found];
  })()`);
  for (const [id, messages] of Object.entries(names)) {
    const shown = await until(`message from ${id} in Trace`, async () => {
      const found = await titles();
      return messages.find((name) => found.includes(name));
    });
    check(true, `Trace shows a message decoded with ${id}`, shown);
  }
  // Leave one row open for the screenshot.
  await evaluate(`document.querySelector('.trace-data-row')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  const rows = () => evaluate('document.querySelectorAll(".trace-data-row").length');
  check((await rows()) > 0, 'Trace has rows', `${await rows()} rows`);
  const decoded = (await api('/api/frames/recent?limit=400')).filter((frame) => Object.keys(frame.signals ?? {}).length);
  check(decoded.length > 0, 'frames carry decoded signal values', `${decoded.length} of the last 400`);
  await checkWords('trace, running');
  await screenshot('trace-running');

  await openTab('graphics');
  await click('#btn-plot-preset-ev');
  await click('#tab-graphics-watch');
  // The seventh column of a watch row is its sample count.
  const samples = () => evaluate(`[...document.querySelectorAll('tr')]
    .map((row) => row.cells)
    .filter((cells) => cells.length >= 8 && /^\\d+$/.test(cells[6].innerText.trim()))
    .map((cells) => Number(cells[6].innerText.trim()))`);
  const first = await until('plotted samples', async () => {
    const counts = await samples();
    return counts.some((count) => count > 0) ? counts : null;
  }).catch(async (error) => {
    await screenshot('graphics-no-data');
    throw error;
  });
  await sleep(2000);
  const later = await samples();
  const total = (counts) => counts.reduce((sum, count) => sum + count, 0);
  check(total(later) > total(first), 'Graphics keeps receiving samples', `${total(first)} then ${total(later)}`);
  await checkWords('graphics, running');
  await screenshot('graphics-running');

  await openTab('split_trace_graphics');
  await screenshot('split-running');
  await checkGated('during measurement');

  const filename = `ui_check_${Date.now()}.asc`;
  await openTab('transmit');
  await choose('#inp-log-filename', filename, 'input');
  await click('#btn-start-logging');
  await until('recorded frames', async () => (await api('/api/health')).recording_frames >= 100);
  await screenshot('recording');
  await click('#btn-stop-logging');
  await until('finished recording', async () => !(await api('/api/health')).recording);
  const file = (await api('/api/logging/files')).find((entry) => entry.filename === filename);
  check(file && file.size_bytes > 0, 'the recording is written', `${filename}, ${file?.size_bytes} bytes`);

  await openTab('recording_review');
  await click('#btn-rr-refresh');
  await until('the recording in the list', () => evaluate(
    `[...document.querySelectorAll('#sel-rr-recording option')].some((o) => o.value === ${JSON.stringify(filename)})`));
  await choose('#sel-rr-recording', filename, 'change');
  await click('#btn-rr-open');
  const replayed = await until('decoded frames in Recording Review', async () => {
    const shown = await text('body');
    return Object.values(names).flat().find((name) => shown.includes(name));
  });
  check(!(await exists('#rr-error-banner')), 'Recording Review reads the recording back', replayed);
  await checkWords('recording review, open');
  await screenshot('recording-review');

  await openTab('trace');
  await shortcut('r');
  await until('stopped measurement', async () => !(await api('/api/health')).running);
  await checkGated('after measurement');

  await openTab('bus-config');
  await checkWords('bus config, after measurement');
  if (!MAC) {
    check(macWords.size === 0, 'no macOS-only words in any view',
      [...macWords].map(([line, view]) => `${view}: ${line}`).join(' | '));
  }

  // Close the window as a user does.
  evaluate('window.close()').catch(() => {});
  // A macOS app stays in the Dock after its last window closes, so ask it to quit there.
  if (MAC) {
    await sleep(3000);
    app.kill('SIGTERM');
  }
  await until('app exit', () => app.exitCode !== null || app.signalCode, 40);
  check(app.exitCode === 0, 'the app quits', `exit code ${app.exitCode}`);
}

// The page screenshots cannot show the window frame or the native menu.
function captureDesktop() {
  const file = path.resolve(outputDir, 'desktop.png');
  const command = process.platform === 'linux' ? ['import', ['-window', 'root', file]]
    : process.platform === 'win32' ? ['powershell', ['-NoProfile', '-Command',
      `Add-Type -AssemblyName System.Windows.Forms,System.Drawing
       $area = [System.Windows.Forms.SystemInformation]::VirtualScreen
       $image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
       [System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
       $image.Save('${file.replaceAll("'", "''")}')`]]
    : null; // Not on macOS: it would capture the person's own desktop.
  if (!command) return;
  const { error, status } = spawnSync(...command, { stdio: 'inherit', timeout: 60000 });
  if (error || status !== 0) console.log(`no desktop capture: ${error?.message ?? `exit ${status}`}`);
}

try {
  await main();
} catch (error) {
  check(false, error.message);
  if (send) await screenshot('failure').catch(() => {});
} finally {
  if (app.exitCode === null) app.kill();
  fs.writeFileSync(path.join(outputDir, 'result.txt'), [...passed, ...failures].join('\n') + '\n');
}
console.log(`${passed.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
