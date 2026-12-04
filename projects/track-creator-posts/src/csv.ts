import { readFileSync } from 'node:fs';

interface CsvRecord {
  /** The file line where the row starts. The header is line 1. */
  line: number;
  cells: string[];
}

export interface Row {
  line: number;
  /** The row's cells by column name, in lower case. A column the row does not reach is ''. */
  cells: Record<string, string>;
}

/** The rows of a CSV with a header, with `required` columns checked. Rows with every cell empty are skipped. Errors call the file `name`. */
export function readRows(path: string, required: string[], name = path): Row[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8').replace(/^﻿/, '');
  } catch (error) {
    throw new Error(`could not read ${name}: ${(error as Error).message}`);
  }
  let records: CsvRecord[];
  try {
    records = parseCsv(text);
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`);
  }
  const [header, ...rows] = records;
  const columns = (header?.cells ?? []).map((c) => c.trim().toLowerCase());
  const missing = required.filter((column) => !columns.includes(column));
  if (missing.length > 0) {
    const found = columns.filter((c) => c !== '').join(', ') || 'none';
    throw new Error(`${name} has no column named ${missing.map((c) => `"${c}"`).join(' or ')}. Its columns: ${found}. The file must be comma-separated, with a header row.`);
  }
  const filled = rows.filter((r) => r.cells.some((c) => c.trim() !== ''));
  if (filled.length === 0) {
    throw new Error(`${name} has no rows`);
  }
  return filled.map((r) => ({ line: r.line, cells: Object.fromEntries(columns.map((column, i) => [column, r.cells[i] ?? ''])) }));
}

export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const lineBreak = ch === '\n' || (ch === '\r' && text[i + 1] !== '\n');
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
      if (lineBreak) {
        line += 1;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      cells.push(field);
      records.push({ line: start, cells });
      cells = [];
      field = '';
      line += 1;
      start = line;
    } else {
      field += ch;
    }
  }
  if (quoted) {
    throw new Error('a quoted field never closes');
  }
  if (field !== '' || cells.length > 0) {
    cells.push(field);
    records.push({ line: start, cells });
  }
  return records;
}
