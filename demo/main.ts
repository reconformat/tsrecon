// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** The demo page: open a recon file, list its variables, plot one against the table's first. */
import {
  detectFormat,
  fromBytes,
  fromUrl,
  openMeld,
  openWall,
  type MeldReader,
  type MeldTable,
  type Wall,
  type WallTable,
} from '../src/index.js';

const $ = (id: string): HTMLElement => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`No #${id}`);
  return element;
};
const urlInput = $('url') as HTMLInputElement;
const fileInput = $('file') as HTMLInputElement;
const status = $('status');
const error = $('error');
const main = document.querySelector('main') as HTMLElement;
const tableSelect = $('table') as HTMLSelectElement;
const filter = $('filter') as HTMLInputElement;
const list = $('variables');
const count = $('count');
const canvas = $('plot') as HTMLCanvasElement;
const info = $('info');

/** Requests and bytes fetched, to show what Range reads save. */
const traffic = { requests: 0, bytes: 0 };
const countingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  traffic.requests++;
  const body = await response.arrayBuffer();
  traffic.bytes += body.byteLength;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

let file: MeldReader | Wall | undefined;
let size: number | undefined;
const MAX_LISTED = 2000;

function report(text: string): void {
  const fetched =
    traffic.requests > 0
      ? ` · ${String(traffic.requests)} request${traffic.requests === 1 ? '' : 's'}, ${kib(traffic.bytes)} fetched` +
        (size === undefined ? '' : ` of ${kib(size)}`)
      : '';
  status.textContent = text + fetched;
}

const kib = (n: number) => (n < 1024 ? `${String(n)} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KiB`);

async function open(input: string | File): Promise<void> {
  error.textContent = '';
  main.hidden = true;
  traffic.requests = traffic.bytes = 0;
  try {
    if (typeof input === 'string') {
      const source = fromUrl(input, { fetch: countingFetch });
      const format = detectFormat(await source.read(0, 14));
      size = await source.size();
      if (format === 'meld') file = await openMeld(source);
      else if (format === 'wall') file = await openWall(source);
      else throw new Error('This is not a recon v01 file');
    } else {
      size = input.size;
      const format = detectFormat(new Uint8Array(await input.slice(0, 14).arrayBuffer()));
      if (format === 'meld') file = await openMeld(fromBytes(input));
      else if (format === 'wall') file = await openWall(input);
      else throw new Error('This is not a recon v01 file');
    }
    const name = typeof input === 'string' ? input : input.name;
    const tables = [...file.tables.keys()];
    tableSelect.replaceChildren(...tables.map((t) => new Option(t, t)));
    main.hidden = tables.length === 0;
    report(`${name}: a ${file.format} with ${String(tables.length)} table${tables.length === 1 ? '' : 's'}`);
    showVariables();
  } catch (e) {
    error.textContent = e instanceof Error ? e.message : String(e);
  }
}

function currentTable(): MeldTable | WallTable | undefined {
  return file?.tables.get(tableSelect.value);
}

function showVariables(): void {
  const table = currentTable();
  if (!table) return;
  const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = table.variables.filter((v) => words.every((w) => v.toLowerCase().includes(w)));
  list.replaceChildren(
    ...matching.slice(0, MAX_LISTED).map((v) => {
      const li = document.createElement('li');
      li.textContent = v;
      li.role = 'option';
      li.addEventListener('click', () => {
        for (const other of list.children) other.removeAttribute('aria-selected');
        li.setAttribute('aria-selected', 'true');
        void plot(table, v);
      });
      return li;
    }),
  );
  count.textContent = `${String(matching.length)} of ${String(table.variables.length)} variables${
    matching.length > MAX_LISTED ? ` (first ${String(MAX_LISTED)} listed)` : ''
  }`;
}

async function plot(table: MeldTable | WallTable, variable: string): Promise<void> {
  error.textContent = '';
  try {
    const xName = table.variables.find((v) => v.toLowerCase() === 'time') ?? table.variables[0] ?? variable;
    const [x, y] = await Promise.all([table.numbers(xName), table.numbers(variable)]);
    const metadata = table.variableMetadata(variable);
    const units = typeof metadata.units === 'string' ? ` [${metadata.units}]` : '';
    draw(x, y, `${variable}${units}`, xName);
    info.textContent =
      `${String(y.length)} values` +
      (table.transform(variable) ? ` · transform ${table.transform(variable) ?? ''}` : '');
    report(status.textContent.split(' · ')[0] ?? '');
  } catch (e) {
    error.textContent = e instanceof Error ? e.message : String(e);
  }
}

function range(values: Float64Array): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) return [0, 1];
  return lo === hi ? [lo - 1, hi + 1] : [lo, hi];
}

function draw(x: Float64Array, y: Float64Array, label: string, xLabel: string): void {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const g = canvas.getContext('2d');
  if (!g) return;
  g.scale(ratio, ratio);
  const style = getComputedStyle(document.body);
  g.fillStyle = style.color;
  g.strokeStyle = style.color;
  g.font = '12px system-ui, sans-serif';
  const pad = { left: 70, right: 16, top: 24, bottom: 36 };
  const [x0, x1] = range(x);
  const [y0, y1] = range(y);
  const px = (v: number) => pad.left + ((v - x0) / (x1 - x0)) * (width - pad.left - pad.right);
  const py = (v: number) => height - pad.bottom - ((v - y0) / (y1 - y0)) * (height - pad.top - pad.bottom);
  // Axes, with their ends labelled
  g.globalAlpha = 0.5;
  g.strokeRect(pad.left, pad.top, width - pad.left - pad.right, height - pad.top - pad.bottom);
  g.globalAlpha = 1;
  g.textAlign = 'right';
  g.fillText(y1.toPrecision(4), pad.left - 6, pad.top + 4);
  g.fillText(y0.toPrecision(4), pad.left - 6, height - pad.bottom);
  g.textAlign = 'center';
  g.fillText(x0.toPrecision(4), pad.left, height - pad.bottom + 16);
  g.fillText(x1.toPrecision(4), width - pad.right, height - pad.bottom + 16);
  g.fillText(xLabel, (pad.left + width - pad.right) / 2, height - 6);
  g.textAlign = 'left';
  g.fillText(label, pad.left, pad.top - 8);
  // The line: NaN (nil) breaks it
  g.strokeStyle = '#4682b4';
  g.lineWidth = 1.5;
  g.beginPath();
  let drawing = false;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const xi = x[i] as number;
    const yi = y[i] as number;
    if (Number.isNaN(xi) || Number.isNaN(yi)) {
      drawing = false;
      continue;
    }
    if (drawing) g.lineTo(px(xi), py(yi));
    else g.moveTo(px(xi), py(yi));
    drawing = true;
  }
  g.stroke();
}

$('open').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = new URL(urlInput.value, location.href).href;
  history.replaceState(null, '', `?url=${encodeURIComponent(urlInput.value)}`);
  void open(url);
});
fileInput.addEventListener('change', () => {
  const picked = fileInput.files?.[0];
  if (picked) void open(picked);
});
tableSelect.addEventListener('change', showVariables);
filter.addEventListener('input', showVariables);

// A sample served with the page: a Modelica robot model's results, 5901 variables
urlInput.value = new URLSearchParams(location.search).get('url') ?? 'legacy-pyrecon-py2-meld/fullRobot.mld';
urlInput.type = 'text';
void open(new URL(urlInput.value, location.href).href);
