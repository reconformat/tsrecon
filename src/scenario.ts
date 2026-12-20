// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * `recon-write SCENARIO OUT`: writes a recon-spec read/write matrix scenario
 * (recon-spec `matrix/README.md`) with tsrecon's writers, as a wall if OUT
 * ends in `.wll` and otherwise a meld. Exits 3 if the scenario needs
 * something the writers cannot do (float 32 columns), 1 on failure, 2 for bad
 * usage.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { decode, type ReconMap, type ReconValue } from './msgpack.js';
import { fileSink } from './node.js';
import { MeldWriter, WallWriter } from './write.js';
import type { WritableValue } from './encode.js';

const USAGE = `Usage: recon-write SCENARIO OUT

Writes a recon-spec matrix scenario (msgpack) as a wall (OUT ending in .wll)
or a meld. Exits 3 if the scenario is not supported.`;

/** @internal Thrown for a scenario the writers cannot write. */
export class UnsupportedScenario extends Error {}

interface Variable {
  name: string;
  type?: string;
  of?: string;
  transform?: string | null;
  metadata?: ReconMap;
}

interface Table {
  name: string;
  metadata?: ReconMap;
  signals: Variable[];
  aliases?: Variable[];
  rows?: ReconValue[][];
}

interface ObjectSpec {
  name: string;
  metadata?: ReconMap;
  fields?: ReconMap[];
}

interface Scenario {
  metadata?: ReconMap;
  tables?: Table[];
  objects?: ObjectSpec[];
}

/** Writer options holding the metadata, if there is any. */
function meta(m: ReconMap | undefined): { metadata?: ReconMap } {
  return m !== undefined && Object.keys(m).length > 0 ? { metadata: m } : {};
}

function aliasOptions(a: Variable): { metadata?: ReconMap; transform?: string } {
  return typeof a.transform === 'string' ? { ...meta(a.metadata), transform: a.transform } : meta(a.metadata);
}

/** A row value as the writers should encode it: integers as bigints (JS numbers are written as float 64). */
function typed(value: ReconValue, type: string | undefined): WritableValue {
  if (type === 'float32') throw new UnsupportedScenario('tsrecon writes numbers as float 64 only');
  if (type === 'int') return typeof value === 'bigint' ? value : BigInt(value as number);
  return value;
}

/** @internal Writes a scenario to a file. */
export async function writeScenario(s: Scenario, path: string): Promise<void> {
  const tables = s.tables ?? [];
  const objects = s.objects ?? [];
  if (tables.some((t) => t.signals.some((v) => v.type === 'float32')))
    throw new UnsupportedScenario('tsrecon writes numbers as float 64 only');
  const sink = await fileSink(path);
  if (path.endsWith('.wll')) {
    const w = new WallWriter(sink, meta(s.metadata));
    const tws = tables.map((t) => {
      const tw = w.addTable(t.name, meta(t.metadata));
      for (const v of t.signals) tw.addSignal(v.name, meta(v.metadata));
      for (const a of t.aliases ?? []) tw.addAlias(a.name, a.of as string, aliasOptions(a));
      return tw;
    });
    const ows = objects.map((o) => w.addObject(o.name, meta(o.metadata)));
    w.finalize();
    tables.forEach((t, k) => {
      for (const row of t.rows ?? []) tws[k]?.addRow(row.map((x, j) => typed(x, t.signals[j]?.type)));
    });
    objects.forEach((o, k) => {
      for (const entry of o.fields ?? []) ows[k]?.addFields(entry);
    });
    await w.close();
  } else {
    const m = new MeldWriter(sink, meta(s.metadata));
    const tws = tables.map((t) => {
      const tw = m.addTable(t.name, meta(t.metadata));
      for (const v of t.signals) tw.addSignal(v.name, meta(v.metadata));
      for (const a of t.aliases ?? []) tw.addAlias(a.name, a.of as string, aliasOptions(a));
      return tw;
    });
    const ows = objects.map((o) => m.addObject(o.name, meta(o.metadata)));
    m.finalize();
    tables.forEach((t, k) => {
      const rows = t.rows ?? [];
      t.signals.forEach((v, j) => {
        tws[k]?.write(
          v.name,
          rows.map((row) => typed(row[j] as ReconValue, v.type)),
        );
      });
    });
    objects.forEach((o, k) => {
      ows[k]?.write(Object.assign({}, ...(o.fields ?? [])) as ReconMap);
    });
    await m.close();
  }
}

/** @internal The command, with its streams passed in for tests. Returns the exit status. */
export async function main(
  args: readonly string[],
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<number> {
  if (args.length !== 2) {
    (args.length === 1 && (args[0] === '-h' || args[0] === '--help') ? out : err)(USAGE + '\n');
    return args.length === 1 && (args[0] === '-h' || args[0] === '--help') ? 0 : 2;
  }
  try {
    const scenario = decode(new Uint8Array(await readFile(args[0] as string))) as unknown as Scenario;
    await writeScenario(scenario, args[1] as string);
    return 0;
  } catch (e) {
    err(`recon-write: ${e instanceof Error ? e.message : String(e)}\n`);
    return e instanceof UnsupportedScenario ? 3 : 1;
  }
}
