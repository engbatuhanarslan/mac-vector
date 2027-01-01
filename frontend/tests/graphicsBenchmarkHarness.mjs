import { performance } from 'node:perf_hooks';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadTsModule } from './loadTsModule.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FRONTEND_DIR = resolve(__dirname, '..');

// Matches App.tsx MAX_SIGNAL_SAMPLES = 3600
export const BENCHMARK_SAMPLE_COUNT = 3600;
export const BENCHMARK_SAMPLE_RATE_HZ = 100;
export const BENCHMARK_DT_SEC = 1 / BENCHMARK_SAMPLE_RATE_HZ;
export const BENCHMARK_WINDOW_SEC = 15;
export const BENCHMARK_VIEWPORT = { width: 1280, height: 720 };

// Matches src/utils/plotScale.ts. MIN_LANE_HEIGHT is the 'medium' plot size, which the mounted
// window uses unless a test passes another one.
export const PLOT_CONSTANTS = {
  PAD_TOP: 26,
  PAD_BOTTOM: 26,
  LANE_GAP: 14,
  MIN_LANE_HEIGHT: 124,
  PAD_L: 68,
  PAD_R_OVERLAY: 68,
  PAD_R_SEPARATE: 18,
  CURSOR_A_PCT: 30,
  CURSOR_B_PCT: 75,
};

/**
 * Deterministic virtual signal specifications (purely analytical, zero randomness).
 * Includes smooth waveforms, high-frequency ripple, slow drift, and sharp transient
 * peaks/valleys inside the default 15 s visible window [20.99, 35.99] so any future
 * decimation/downsampling optimization can be verified for extrema preservation.
 */
export const VIRTUAL_SIGNAL_SPECS = [
  {
    key: 'CAN1.Inverter_Status.MotorRPM',
    channel: 'CAN1',
    message: 'Inverter_Status',
    signal: 'MotorRPM',
    label: 'CAN1 · MotorRPM',
    unit: 'rpm',
    color: '#38bdf8',
    axis: 'Y1',
    pane: 1,
    visible: true,
    spikes: [
      { t: 28.0, v: 5200, kind: 'peak' },
      { t: 31.0, v: 150, kind: 'valley' },
    ],
    evalAt(t) {
      if (Math.abs(t - 28.0) < 0.0051) return 5200;
      if (Math.abs(t - 31.0) < 0.0051) return 150;
      return 2500 + 1800 * Math.sin(2 * Math.PI * 0.18 * t) + 350 * Math.cos(2 * Math.PI * 1.3 * t);
    },
  },
  {
    key: 'CAN1.BMS_Pack.PackVoltageV',
    channel: 'CAN1',
    message: 'BMS_Pack',
    signal: 'PackVoltageV',
    label: 'CAN1 · PackVoltageV',
    unit: 'V',
    color: '#34d399',
    axis: 'Y1',
    pane: 2,
    visible: true,
    spikes: [],
    evalAt(t) {
      return 385 - 0.45 * t + 8 * Math.sin(2 * Math.PI * 0.09 * t);
    },
  },
  {
    key: 'CAN1.BMS_Pack.PackCurrentA',
    channel: 'CAN1',
    message: 'BMS_Pack',
    signal: 'PackCurrentA',
    label: 'CAN1 · PackCurrentA',
    unit: 'A',
    color: '#fbbf24',
    axis: 'Y2',
    pane: 2,
    visible: true,
    spikes: [],
    evalAt(t) {
      return 120 + 95 * Math.sin(2 * Math.PI * 0.25 * t + 0.7) + 25 * Math.sin(2 * Math.PI * 2.1 * t);
    },
  },
  {
    key: 'CAN1.VCU_DriveCommand.TorqueRequestNm',
    channel: 'CAN1',
    message: 'VCU_DriveCommand',
    signal: 'TorqueRequestNm',
    label: 'CAN1 · TorqueRequestNm',
    unit: 'Nm',
    color: '#fb923c',
    axis: 'Y1',
    pane: 3,
    visible: true,
    spikes: [],
    evalAt(t) {
      const cycle = t % 10;
      const base = cycle < 4 ? 50 + 60 * cycle : cycle < 7 ? 290 - 110 * (cycle - 4) : -40 + 30 * (cycle - 7);
      return base + 12 * Math.sin(2 * Math.PI * 1.7 * t);
    },
  },
  {
    key: 'CAN1.Thermal.InverterTempC',
    channel: 'CAN1',
    message: 'Thermal',
    signal: 'InverterTempC',
    label: 'CAN1 · InverterTempC',
    unit: 'degC',
    color: '#2dd4bf',
    axis: 'Y1',
    pane: 4,
    visible: true,
    spikes: [],
    evalAt(t) {
      return 42 + 0.6 * t + 1.5 * Math.sin(2 * Math.PI * 0.05 * t);
    },
  },
  {
    key: 'CAN2.Chassis.VehicleSpeedKph',
    channel: 'CAN2',
    message: 'Chassis',
    signal: 'VehicleSpeedKph',
    label: 'CAN2 · VehicleSpeedKph',
    unit: 'kph',
    color: '#f87171',
    axis: 'Y1',
    pane: 5,
    visible: true,
    spikes: [],
    evalAt(t) {
      return 72 + 65 * Math.sin(2 * Math.PI * 0.07 * t - 0.5) + 5 * Math.cos(2 * Math.PI * 0.8 * t);
    },
  },
  {
    key: 'CAN2.Steering.SteeringAngleDeg',
    channel: 'CAN2',
    message: 'Steering',
    signal: 'SteeringAngleDeg',
    label: 'CAN2 · SteeringAngleDeg',
    unit: 'deg',
    color: '#a3e635',
    axis: 'Y2',
    pane: 5,
    visible: true,
    spikes: [],
    evalAt(t) {
      return 180 * Math.sin(2 * Math.PI * 0.14 * t) * Math.cos(2 * Math.PI * 0.04 * t);
    },
  },
  {
    key: 'CAN2.Suspension.WheelAccelG',
    channel: 'CAN2',
    message: 'Suspension',
    signal: 'WheelAccelG',
    label: 'CAN2 · WheelAccelG',
    unit: 'g',
    color: '#60a5fa',
    axis: 'Y1',
    pane: 6,
    visible: true,
    spikes: [
      { t: 29.5, v: 3.2, kind: 'peak' },
      { t: 33.2, v: -2.9, kind: 'valley' },
    ],
    evalAt(t) {
      if (Math.abs(t - 29.5) < 0.0051) return 3.2;
      if (Math.abs(t - 33.2) < 0.0051) return -2.9;
      return 0.8 * Math.sin(2 * Math.PI * 3.7 * t) + 0.4 * Math.cos(2 * Math.PI * 7.3 * t);
    },
  },
];

export function generateDeterministicDataset({
  sampleCount = BENCHMARK_SAMPLE_COUNT,
  dtSec = BENCHMARK_DT_SEC,
  startTimeSec = 0,
} = {}) {
  const buffers = new Map();
  const nowMono = 10_000;
  const availableSignals = [];
  const selectedSignals = [];

  for (const spec of VIRTUAL_SIGNAL_SPECS) {
    const pts = new Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      const t = Math.round((startTimeSec + i * dtSec) * 1000) / 1000;
      const v = spec.evalAt(t);
      pts[i] = { t, v };
    }
    buffers.set(spec.key, pts);
    availableSignals.push({
      key: spec.key,
      channel: spec.channel,
      message: spec.message,
      signal: spec.signal,
      unit: spec.unit,
      lastSeenMonoMs: nowMono,
    });
    selectedSignals.push({
      key: spec.key,
      label: spec.label,
      unit: spec.unit,
      color: spec.color,
      axis: spec.axis,
      pane: spec.pane,
      visible: spec.visible,
    });
  }

  return { buffers, availableSignals, selectedSignals };
}

export function appendDeterministicBatch(buffers, nextStepIndex, batchSize = 10, maxSamples = BENCHMARK_SAMPLE_COUNT) {
  for (const spec of VIRTUAL_SIGNAL_SPECS) {
    const buf = buffers.get(spec.key);
    if (!buf) continue;
    for (let j = 0; j < batchSize; j++) {
      const idx = nextStepIndex + j;
      const t = Math.round(idx * BENCHMARK_DT_SEC * 1000) / 1000;
      buf.push({ t, v: spec.evalAt(t) });
    }
    if (buf.length > maxSamples) {
      buf.splice(0, buf.length - maxSamples);
    }
  }
}

export function interpolateReference(points, t) {
  if (!points.length) return null;
  if (t <= points[0].t) return points[0].v;
  if (t >= points[points.length - 1].t) return points[points.length - 1].v;
  let lo = 0;
  let hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(1, lo);
  const p0 = points[idx - 1];
  const p1 = points[idx];
  const span = p1.t - p0.t;
  if (span <= 1e-9) return p1.v;
  return p0.v + ((t - p0.t) / span) * (p1.v - p0.v);
}

/**
 * Lightweight Canvas2D context that counts every draw call during timed runs
 * and optionally records exact geometry (polylines, arcs, texts) during correctness runs.
 */
class BenchmarkCanvas2DContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.fillStyle = '#000000';
    this.strokeStyle = '#000000';
    this.lineWidth = 1;
    this.lineJoin = 'miter';
    this.lineCap = 'butt';
    this.font = '10px sans-serif';
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
    this.globalAlpha = 1;

    this._captureGeometry = false;
    this._currentPath = [];
    this._currentClip = null;
    this._stateStack = [];

    this.resetFrameMetrics();
  }

  setCaptureGeometry(enabled) {
    this._captureGeometry = enabled;
  }

  resetFrameMetrics() {
    this.counters = {
      moveTo: 0,
      lineTo: 0,
      stroke: 0,
      fill: 0,
      fillRect: 0,
      strokeRect: 0,
      clearRect: 0,
      arc: 0,
      fillText: 0,
      measureText: 0,
      setLineDash: 0,
      drawImage: 0,
      beginPath: 0,
      clip: 0,
    };
    this.recorded = {
      polylines: [],
      arcs: [],
      texts: [],
    };
    this._currentPath = [];
    this._currentClip = null;
    this._stateStack = [];
  }

  getTotalDrawOps() {
    const c = this.counters;
    return (
      c.moveTo +
      c.lineTo +
      c.stroke +
      c.fill +
      c.fillRect +
      c.strokeRect +
      c.clearRect +
      c.arc +
      c.fillText +
      c.drawImage
    );
  }

  save() {
    this._stateStack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      clip: this._currentClip,
    });
  }

  restore() {
    const prev = this._stateStack.pop();
    if (prev) {
      this.fillStyle = prev.fillStyle;
      this.strokeStyle = prev.strokeStyle;
      this.lineWidth = prev.lineWidth;
      this._currentClip = prev.clip;
    }
  }

  scale() {}
  translate() {}
  setTransform() {}
  resetTransform() {}

  beginPath() {
    this.counters.beginPath++;
    if (this._captureGeometry) {
      this._currentPath = [];
    }
  }

  closePath() {}

  rect(x, y, w, h) {
    if (this._captureGeometry) {
      this._currentPath.push({ op: 'rect', x, y, w, h });
    }
  }

  clip() {
    this.counters.clip++;
    if (this._captureGeometry) {
      const lastRect = [...this._currentPath].reverse().find((p) => p.op === 'rect');
      if (lastRect) {
        this._currentClip = { x: lastRect.x, y: lastRect.y, w: lastRect.w, h: lastRect.h };
      }
    }
  }

  moveTo(x, y) {
    this.counters.moveTo++;
    if (this._captureGeometry) {
      this._currentPath.push({ op: 'moveTo', x, y });
    }
  }

  lineTo(x, y) {
    this.counters.lineTo++;
    if (this._captureGeometry) {
      this._currentPath.push({ op: 'lineTo', x, y });
    }
  }

  quadraticCurveTo() {}
  bezierCurveTo() {}

  arc(x, y, r, startAngle, endAngle) {
    this.counters.arc++;
    if (this._captureGeometry) {
      this._currentPath.push({ op: 'arc', x, y, r, startAngle, endAngle });
    }
  }

  stroke() {
    this.counters.stroke++;
    if (this._captureGeometry) {
      const pts = [];
      for (const seg of this._currentPath) {
        if (seg.op === 'moveTo' || seg.op === 'lineTo') {
          pts.push({ x: seg.x, y: seg.y });
        }
      }
      if (pts.length >= 3) {
        this.recorded.polylines.push({
          color: this.strokeStyle,
          lineWidth: this.lineWidth,
          clip: this._currentClip ? { ...this._currentClip } : null,
          points: pts,
        });
      }
    }
  }

  fill() {
    this.counters.fill++;
    if (this._captureGeometry) {
      for (const seg of this._currentPath) {
        if (seg.op === 'arc') {
          this.recorded.arcs.push({
            color: this.fillStyle,
            x: seg.x,
            y: seg.y,
            r: seg.r,
            clip: this._currentClip ? { ...this._currentClip } : null,
          });
        }
      }
    }
  }

  fillRect() {
    this.counters.fillRect++;
  }

  strokeRect() {
    this.counters.strokeRect++;
  }

  clearRect() {
    this.counters.clearRect++;
  }

  fillText(text, x, y) {
    this.counters.fillText++;
    if (this._captureGeometry) {
      this.recorded.texts.push({ text: String(text), x, y, fillStyle: this.fillStyle });
    }
  }

  measureText(text) {
    this.counters.measureText++;
    return { width: String(text).length * 6.5 };
  }

  setLineDash() {
    this.counters.setLineDash++;
  }

  drawImage() {
    this.counters.drawImage++;
  }
}

/**
 * Minimal in-memory DOM implementation sufficient for React 18 createRoot()
 * to mount and update GraphicsWindow cleanly in Node without extra dependencies.
 */
function createMinimalDomEnvironment({ viewport = BENCHMARK_VIEWPORT, initialStorage = {} } = {}) {
  const storageMap = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
    clear: () => storageMap.clear(),
  };

  class MiniEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      let set = this._listeners.get(type);
      if (!set) {
        set = new Set();
        this._listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const set = this._listeners.get(evt?.type);
      if (!set) return true;
      for (const fn of [...set]) fn(evt);
      return true;
    }
  }

  class MiniNode extends MiniEventTarget {
    constructor(nodeType, nodeName, ownerDocument) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      if (this.nodeType === 3) {
        this.nodeValue = String(val ?? '');
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (val !== '' && val !== null && val !== undefined) {
        this.appendChild(this.ownerDocument.createTextNode(String(val)));
      }
    }
  }

  class MiniTextNode extends MiniNode {
    constructor(text, ownerDocument) {
      super(3, '#text', ownerDocument);
      this.nodeValue = String(text ?? '');
    }
  }

  class MiniCommentNode extends MiniNode {
    constructor(text, ownerDocument) {
      super(8, '#comment', ownerDocument);
      this.nodeValue = String(text ?? '');
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, ownerDocument) {
      const upper = String(tagName).toUpperCase();
      super(1, upper, ownerDocument);
      this.tagName = upper;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this.attributes = new Map();
      this.style = {};
      this.dataset = {};
      this.className = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.selected = false;
      this.defaultSelected = false;
      this.multiple = false;
      this.clientWidth = viewport.width;
      this.clientHeight = viewport.height;
      this._ctx2d = null;
      this.width = 0;
      this.height = 0;
    }
    get options() {
      const opts = [];
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (c.tagName === 'OPTION') opts.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return opts;
    }
    setAttribute(name, value) {
      const s = String(value);
      this.attributes.set(name, s);
      if (name === 'class') this.className = s;
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === 'class') this.className = '';
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    getBoundingClientRect() {
      return {
        left: 0,
        top: 0,
        right: this.clientWidth || viewport.width,
        bottom: this.clientHeight || viewport.height,
        width: this.clientWidth || viewport.width,
        height: this.clientHeight || viewport.height,
        x: 0,
        y: 0,
      };
    }
    focus() {}
    blur() {}
    getContext(kind) {
      if (this.tagName !== 'CANVAS' || kind !== '2d') return null;
      if (!this._ctx2d) {
        this._ctx2d = new BenchmarkCanvas2DContext(this);
      }
      return this._ctx2d;
    }
    querySelector(selector) {
      const tag = selector.toUpperCase();
      const stack = [...this.childNodes];
      while (stack.length) {
        const node = stack.shift();
        if (node.nodeType === 1) {
          if (node.tagName === tag) return node;
          stack.push(...node.childNodes);
        }
      }
      return null;
    }
  }

  const canvases = [];
  const doc = new MiniNode(9, '#document', null);
  doc.ownerDocument = null;
  doc.defaultView = null;
  doc.createElement = (tag) => {
    const el = new MiniElement(tag, doc);
    if (el.tagName === 'CANVAS') canvases.push(el);
    return el;
  };
  doc.createElementNS = (_ns, tag) => doc.createElement(tag);
  doc.createTextNode = (text) => new MiniTextNode(text, doc);
  doc.createComment = (text) => new MiniCommentNode(text, doc);
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  // Deterministic manual scheduler for requestAnimationFrame & setInterval
  let nextRafId = 1;
  const rafQueue = new Map();
  let nextIntervalId = 1;
  const intervalMap = new Map();
  let simulatedNowMs = 0;

  const win = new MiniEventTarget();
  win.document = doc;
  win.localStorage = localStorage;
  win.devicePixelRatio = 1;
  win.innerWidth = viewport.width;
  win.innerHeight = viewport.height;
  win.navigator = { userAgent: 'node-graphics-benchmark' };
  win.HTMLElement = MiniElement;
  win.Element = MiniElement;
  win.Node = MiniNode;
  win.HTMLIFrameElement = class {};
  win.performance = performance;
  win.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  win.setInterval = (cb, ms) => {
    const id = nextIntervalId++;
    intervalMap.set(id, { cb, ms });
    return id;
  };
  win.clearInterval = (id) => {
    intervalMap.delete(id);
  };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.ResizeObserver = class {
    constructor(cb) {
      this._cb = cb;
    }
    observe(target) {
      this._cb([{ target, contentRect: { width: target.clientWidth, height: target.clientHeight } }], this);
    }
    unobserve() {}
    disconnect() {}
  };
  doc.defaultView = win;

  const stepAnimationFrame = (dtMs = 16.6667) => {
    simulatedNowMs += dtMs;
    const pending = [...rafQueue.entries()];
    rafQueue.clear();
    const t0 = performance.now();
    for (const [, cb] of pending) {
      cb(simulatedNowMs);
    }
    const elapsedMs = performance.now() - t0;
    return { callbackCount: pending.length, elapsedMs };
  };

  const triggerIntervals = () => {
    const t0 = performance.now();
    for (const { cb } of [...intervalMap.values()]) {
      cb();
    }
    return performance.now() - t0;
  };

  return {
    window: win,
    document: doc,
    canvases,
    rafQueue,
    intervalMap,
    stepAnimationFrame,
    triggerIntervals,
  };
}

function installGlobals(env) {
  const keys = [
    'window',
    'document',
    'localStorage',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'HTMLElement',
    'Element',
    'Node',
  ];
  const prev = new Map();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  globalThis.window = env.window;
  globalThis.document = env.document;
  globalThis.localStorage = env.window.localStorage;
  globalThis.ResizeObserver = env.window.ResizeObserver;
  globalThis.requestAnimationFrame = env.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = env.window.cancelAnimationFrame;
  globalThis.HTMLElement = env.window.HTMLElement;
  globalThis.Element = env.window.Element;
  globalThis.Node = env.window.Node;

  return () => {
    for (const [k, desc] of prev.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  };
}

async function flushReactWork() {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeTimings(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sorted.length ? sum / sorted.length : 0;
  const median = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const min = sorted[0] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  return {
    count: sorted.length,
    medianMs: Number(median.toFixed(4)),
    meanMs: Number(mean.toFixed(4)),
    p95Ms: Number(p95.toFixed(4)),
    minMs: Number(min.toFixed(4)),
    maxMs: Number(max.toFixed(4)),
    equivFpsAtMedian: median > 0 ? Number((1000 / median).toFixed(1)) : 0,
  };
}

let cachedReactModules = null;
async function loadReactAndGraphics() {
  if (cachedReactModules) return cachedReactModules;
  const reactUrl = pathToFileURL(resolve(FRONTEND_DIR, 'node_modules/react/index.js')).href;
  const reactDomClientUrl = pathToFileURL(resolve(FRONTEND_DIR, 'node_modules/react-dom/client.js')).href;
  const React = (await import(reactUrl)).default;
  const { createRoot } = await import(reactDomClientUrl);
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');
  const { DEFAULT_GRAPHICS_SETTINGS, GRAPHICS_SETTINGS_STORAGE_KEY } = await loadTsModule(
    'src/components/graphicsConfig.ts'
  );
  cachedReactModules = {
    React,
    createRoot,
    GraphicsWindow,
    DEFAULT_GRAPHICS_SETTINGS,
    GRAPHICS_SETTINGS_STORAGE_KEY,
  };
  return cachedReactModules;
}

/**
 * Mounts the real GraphicsWindow component in the minimal DOM environment,
 * renders frames via its real requestAnimationFrame loop, and returns the
 * live canvas context, recorded frame metrics, and cleanup function.
 */
export async function mountRealGraphicsWindow({
  layoutMode = 'separate',
  dataset = generateDeterministicDataset(),
  viewport = BENCHMARK_VIEWPORT,
  props = {},
} = {}) {
  const {
    React,
    createRoot,
    GraphicsWindow,
    DEFAULT_GRAPHICS_SETTINGS,
    GRAPHICS_SETTINGS_STORAGE_KEY,
  } = await loadReactAndGraphics();

  const initialSettings = {
    ...DEFAULT_GRAPHICS_SETTINGS,
    layoutMode,
  };

  const env = createMinimalDomEnvironment({
    viewport,
    initialStorage: {
      [GRAPHICS_SETTINGS_STORAGE_KEY]: JSON.stringify(initialSettings),
    },
  });
  const restoreGlobals = installGlobals(env);

  const container = env.document.createElement('div');
  env.document.body.appendChild(container);
  const root = createRoot(container);

  const signalBuffersRef = { current: dataset.buffers };
  const noop = () => {};

  try {
    root.render(
      React.createElement(GraphicsWindow, {
        signalBuffersRef,
        availableSignals: dataset.availableSignals,
        activeWindowSeconds: 5,
        selectedSignals: dataset.selectedSignals,
        status: { running: true, recording: false, replaying: false, channels: {} },
        wsConnected: true,
        onToggleSignal: noop,
        onChangeAxis: noop,
        onChangeColor: noop,
        onToggleVisible: noop,
        onChangeYBounds: noop,
        plotSize: 'medium',
        cursorMode: 'two',
        ...props,
      })
    );
    await flushReactWork();
  } catch (err) {
    try {
      root.unmount();
      await flushReactWork();
    } catch {
      // ignore unmount error after failed mount
    }
    restoreGlobals();
    throw err;
  }

  const canvas = container.querySelector('canvas');
  if (!canvas) {
    root.unmount();
    await flushReactWork();
    restoreGlobals();
    throw new Error('GraphicsWindow did not mount a <canvas> element');
  }
  const ctx = canvas.getContext('2d');

  return {
    env,
    container,
    canvas,
    ctx,
    dataset,
    signalBuffersRef,
    flushReactWork,
    async unmount() {
      root.unmount();
      await flushReactWork();
      restoreGlobals();
    },
  };
}

/**
 * Verifies plotted-data correctness against the real canvas draw calls and DOM output
 * produced by GraphicsWindow for the deterministic dataset.
 */
export async function verifyPlottedDataCorrectness({ layoutMode = 'separate' } = {}) {
  const dataset = generateDeterministicDataset();
  const mounted = await mountRealGraphicsWindow({ layoutMode, dataset });
  const errors = [];
  const details = {
    layoutMode,
    canvasWidth: 0,
    canvasHeight: 0,
    signalsVerified: 0,
    spikesVerified: 0,
    cursorsVerified: 0,
    polylinesCaptured: 0,
  };

  try {
    const { env, canvas, ctx, container } = mounted;
    // Step one frame to establish canvas size, then capture one clean frame
    env.stepAnimationFrame();
    ctx.setCaptureGeometry(true);
    ctx.resetFrameMetrics();
    const step = env.stepAnimationFrame();

    if (step.callbackCount < 1) {
      errors.push('requestAnimationFrame loop did not execute');
    }

    details.canvasWidth = canvas.width;
    details.canvasHeight = canvas.height;
    details.polylinesCaptured = ctx.recorded.polylines.length;

    const nSignals = VIRTUAL_SIGNAL_SPECS.length;
    const width = BENCHMARK_VIEWPORT.width;
    const padL = PLOT_CONSTANTS.PAD_L;
    const padR = layoutMode === 'overlay' ? PLOT_CONSTANTS.PAD_R_OVERLAY : PLOT_CONSTANTS.PAD_R_SEPARATE;
    const plotW = Math.max(80, width - padL - padR);

    const minNeededHeight =
      layoutMode === 'separate'
        ? PLOT_CONSTANTS.PAD_TOP +
          PLOT_CONSTANTS.PAD_BOTTOM +
          nSignals * PLOT_CONSTANTS.MIN_LANE_HEIGHT +
          (nSignals - 1) * PLOT_CONSTANTS.LANE_GAP
        : BENCHMARK_VIEWPORT.height;
    const targetHeight = Math.max(BENCHMARK_VIEWPORT.height, minNeededHeight);
    const totalPlotH = Math.max(80, targetHeight - PLOT_CONSTANTS.PAD_TOP - PLOT_CONSTANTS.PAD_BOTTOM);
    const laneH =
      layoutMode === 'separate'
        ? (totalPlotH - PLOT_CONSTANTS.LANE_GAP * (nSignals - 1)) / nSignals
        : totalPlotH;

    const tMax = (BENCHMARK_SAMPLE_COUNT - 1) * BENCHMARK_DT_SEC; // 35.99
    const tMin = tMax - BENCHMARK_WINDOW_SEC; // 20.99
    const tA = tMin + (PLOT_CONSTANTS.CURSOR_A_PCT / 100) * BENCHMARK_WINDOW_SEC;
    const tB = tMin + (PLOT_CONSTANTS.CURSOR_B_PCT / 100) * BENCHMARK_WINDOW_SEC;
    const xA = padL + (PLOT_CONSTANTS.CURSOR_A_PCT / 100) * plotW;
    const xB = padL + (PLOT_CONSTANTS.CURSOR_B_PCT / 100) * plotW;

    // Precompute overlay axis auto-ranges if needed
    const computeAutoRange = (specs) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (const spec of specs) {
        const pts = dataset.buffers.get(spec.key);
        for (const p of pts) {
          if (p.t >= tMin && p.t <= tMax) {
            if (p.v < lo) lo = p.v;
            if (p.v > hi) hi = p.v;
          }
        }
      }
      const margin = (hi - lo) * 0.14;
      return [lo - margin, hi + margin];
    };

    const overlayY1 = computeAutoRange(VIRTUAL_SIGNAL_SPECS.filter((s) => s.axis === 'Y1'));
    const overlayY2 = computeAutoRange(VIRTUAL_SIGNAL_SPECS.filter((s) => s.axis === 'Y2'));

    VIRTUAL_SIGNAL_SPECS.forEach((spec, idx) => {
      const poly = ctx.recorded.polylines.find((p) => p.color === spec.color);
      if (!poly) {
        errors.push(`Missing plotted polyline for ${spec.key} (${spec.color})`);
        return;
      }

      const laneY =
        layoutMode === 'separate'
          ? PLOT_CONSTANTS.PAD_TOP + idx * (laneH + PLOT_CONSTANTS.LANE_GAP)
          : PLOT_CONSTANTS.PAD_TOP;
      const plotH = layoutMode === 'separate' ? laneH : totalPlotH;

      const [yMin, yMax] =
        layoutMode === 'separate'
          ? computeAutoRange([spec])
          : spec.axis === 'Y1'
          ? overlayY1
          : overlayY2;
      const ySpan = yMax - yMin;

      // 1. Time coverage check: plotted polyline spans [tMin, tMax]
      const xs = poly.points.map((p) => p.x);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      if (minX > padL + 2) {
        errors.push(`${spec.key}: polyline starts late (minX=${minX.toFixed(1)}, padL=${padL})`);
      }
      if (maxX < padL + plotW - 2) {
        errors.push(`${spec.key}: polyline ends early (maxX=${maxX.toFixed(1)}, right=${(padL + plotW).toFixed(1)})`);
      }

      // 2. Coordinate-to-value fidelity check across sampled plotted vertices
      const pts = dataset.buffers.get(spec.key);
      const stride = Math.max(1, Math.floor(poly.points.length / 80));
      let maxRelErr = 0;
      for (let i = 0; i < poly.points.length; i += stride) {
        const pt = poly.points[i];
        const tDrawn = tMin + ((pt.x - padL) / plotW) * BENCHMARK_WINDOW_SEC;
        if (tDrawn < tMin - 0.02 || tDrawn > tMax + 0.02) continue;
        const vDrawn = yMin + (1 - (pt.y - laneY) / plotH) * ySpan;
        const vExpected = interpolateReference(pts, tDrawn);
        const relErr = Math.abs(vDrawn - vExpected) / Math.max(1e-6, ySpan);
        if (relErr > maxRelErr) maxRelErr = relErr;
      }
      if (maxRelErr > 0.005) {
        errors.push(`${spec.key}: plotted coordinate error ${(maxRelErr * 100).toFixed(3)}% > 0.5%`);
      }

      // 3. Transient spike / extrema preservation check (important for future decimation!)
      for (const spike of spec.spikes) {
        const expectedX = padL + ((spike.t - tMin) / BENCHMARK_WINDOW_SEC) * plotW;
        const expectedY = laneY + (1 - (spike.v - yMin) / ySpan) * plotH;
        let bestDistY = Infinity;
        for (const pt of poly.points) {
          if (Math.abs(pt.x - expectedX) <= 2.5) {
            const dy = Math.abs(pt.y - expectedY);
            if (dy < bestDistY) bestDistY = dy;
          }
        }
        if (bestDistY > 2.0) {
          errors.push(
            `${spec.key}: transient ${spike.kind} at t=${spike.t}s (v=${spike.v}) not preserved within 2px (bestDistY=${bestDistY.toFixed(2)}px)`
          );
        } else {
          details.spikesVerified++;
        }
      }

      // 4. Cursor A & B intersection marker checks
      const cursorTargets = [
        { name: 'A', t: tA, x: xA },
        { name: 'B', t: tB, x: xB },
      ];
      for (const ct of cursorTargets) {
        const vExpected = interpolateReference(pts, ct.t);
        const yExpected = laneY + (1 - (vExpected - yMin) / ySpan) * plotH;
        const match = ctx.recorded.arcs.find(
          (a) => a.color === spec.color && Math.abs(a.x - ct.x) < 1.5 && Math.abs(a.y - yExpected) < 1.5
        );
        if (!match) {
          errors.push(`${spec.key}: missing or misplaced cursor ${ct.name} intersection marker`);
        } else {
          details.cursorsVerified++;
        }
      }

      details.signalsVerified++;
    });

    // 5. Verify DOM Watch Table includes all plotted signals with numeric readouts
    const domText = container.textContent;
    for (const spec of VIRTUAL_SIGNAL_SPECS) {
      if (!domText.includes(spec.signal)) {
        errors.push(`DOM watch/legend missing signal name ${spec.signal}`);
      }
    }

    // 6. Verify repeatability: a second captured frame with identical buffers produces identical draw counters
    const firstCounters = { ...ctx.counters };
    ctx.resetFrameMetrics();
    env.stepAnimationFrame();
    const secondCounters = { ...ctx.counters };
    for (const [k, v] of Object.entries(firstCounters)) {
      if (secondCounters[k] !== v) {
        errors.push(`Non-deterministic canvas counter "${k}": frame1=${v}, frame2=${secondCounters[k]}`);
      }
    }

    return {
      ok: errors.length === 0,
      errors,
      details,
      drawCounters: firstCounters,
      totalDrawOps: Object.values(firstCounters).reduce((a, b) => a + b, 0),
    };
  } finally {
    await mounted.unmount();
  }
}

/**
 * Runs a single benchmark scenario and returns repeatable timing + draw-call metrics.
 */
export async function runGraphicsBenchmarkScenario({
  name,
  layoutMode = 'separate',
  warmupFrames = 15,
  measuredFrames = 120,
  rounds = 3,
  streamLiveUpdates = false,
  batchSizePerFrame = 10,
} = {}) {
  const roundMedians = [];
  const allFrameTimings = [];
  const readoutTimings = [];
  let drawCountersSnapshot = null;
  let totalDrawOpsPerFrame = 0;

  for (let r = 0; r < rounds; r++) {
    const dataset = generateDeterministicDataset();
    const mounted = await mountRealGraphicsWindow({ layoutMode, dataset });
    try {
      const { env, ctx } = mounted;
      ctx.setCaptureGeometry(false);

      let nextStepIndex = BENCHMARK_SAMPLE_COUNT;

      // Warmup
      for (let i = 0; i < warmupFrames; i++) {
        if (streamLiveUpdates) {
          appendDeterministicBatch(dataset.buffers, nextStepIndex, batchSizePerFrame);
          nextStepIndex += batchSizePerFrame;
        }
        env.stepAnimationFrame();
      }

      // Measured frames
      const roundSamples = [];
      for (let i = 0; i < measuredFrames; i++) {
        if (streamLiveUpdates) {
          appendDeterministicBatch(dataset.buffers, nextStepIndex, batchSizePerFrame);
          nextStepIndex += batchSizePerFrame;
        }
        ctx.resetFrameMetrics();
        const { elapsedMs } = env.stepAnimationFrame();
        roundSamples.push(elapsedMs);
        allFrameTimings.push(elapsedMs);

        if (r === 0 && i === 0) {
          drawCountersSnapshot = { ...ctx.counters };
          totalDrawOpsPerFrame = ctx.getTotalDrawOps();
        }

        // Every 12 frames (~200 ms at 60 FPS), fire the 5 Hz React readout/watch-table refresh
        if (streamLiveUpdates && (i + 1) % 12 === 0) {
          const tReadout0 = performance.now();
          env.triggerIntervals();
          await mounted.flushReactWork();
          readoutTimings.push(performance.now() - tReadout0);
        }
      }

      roundMedians.push(summarizeTimings(roundSamples).medianMs);
    } finally {
      await mounted.unmount();
    }
  }

  return {
    name,
    layoutMode,
    signals: VIRTUAL_SIGNAL_SPECS.length,
    samplesPerSignal: BENCHMARK_SAMPLE_COUNT,
    totalBufferedSamples: VIRTUAL_SIGNAL_SPECS.length * BENCHMARK_SAMPLE_COUNT,
    windowSec: BENCHMARK_WINDOW_SEC,
    viewport: BENCHMARK_VIEWPORT,
    streamLiveUpdates,
    warmupFrames,
    measuredFrames,
    rounds,
    roundMedianFrameMs: roundMedians,
    frameTiming: summarizeTimings(allFrameTimings),
    readoutUpdateTiming: streamLiveUpdates ? summarizeTimings(readoutTimings) : null,
    drawOpsPerFrame: {
      total: totalDrawOpsPerFrame,
      lineTo: drawCountersSnapshot?.lineTo ?? 0,
      moveTo: drawCountersSnapshot?.moveTo ?? 0,
      stroke: drawCountersSnapshot?.stroke ?? 0,
      arc: drawCountersSnapshot?.arc ?? 0,
      fillText: drawCountersSnapshot?.fillText ?? 0,
      measureText: drawCountersSnapshot?.measureText ?? 0,
      fillRect: drawCountersSnapshot?.fillRect ?? 0,
    },
  };
}

export async function runFullGraphicsBaselineSuite({
  warmupFrames = 15,
  measuredFrames = 120,
  rounds = 3,
} = {}) {
  const correctness = {
    separate: await verifyPlottedDataCorrectness({ layoutMode: 'separate' }),
    overlay: await verifyPlottedDataCorrectness({ layoutMode: 'overlay' }),
  };

  const scenarios = [
    await runGraphicsBenchmarkScenario({
      name: 'separate_8sig_3600pts',
      layoutMode: 'separate',
      warmupFrames,
      measuredFrames,
      rounds,
      streamLiveUpdates: false,
    }),
    await runGraphicsBenchmarkScenario({
      name: 'overlay_8sig_3600pts',
      layoutMode: 'overlay',
      warmupFrames,
      measuredFrames,
      rounds,
      streamLiveUpdates: false,
    }),
    await runGraphicsBenchmarkScenario({
      name: 'separate_8sig_live_rollover_5hz_readout',
      layoutMode: 'separate',
      warmupFrames: Math.min(10, warmupFrames),
      measuredFrames: Math.min(60, measuredFrames),
      rounds,
      streamLiveUpdates: true,
      batchSizePerFrame: 10,
    }),
  ];

  return {
    benchmarkVersion: '1.0',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    inputs: {
      signalCount: VIRTUAL_SIGNAL_SPECS.length,
      samplesPerSignal: BENCHMARK_SAMPLE_COUNT,
      totalBufferedSamples: VIRTUAL_SIGNAL_SPECS.length * BENCHMARK_SAMPLE_COUNT,
      sampleRateHz: BENCHMARK_SAMPLE_RATE_HZ,
      windowSec: BENCHMARK_WINDOW_SEC,
      viewport: BENCHMARK_VIEWPORT,
      signals: VIRTUAL_SIGNAL_SPECS.map((s) => ({
        key: s.key,
        unit: s.unit,
        axis: s.axis,
        pane: s.pane,
        spikes: s.spikes,
      })),
    },
    correctness,
    scenarios,
  };
}
