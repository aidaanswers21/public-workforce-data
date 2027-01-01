// The repository's one streaming CSV reader. It lives in the jurisdiction kit,
// which is itself neutral, and this file is the only one here that says so.
import { collapseWhitespace } from '@public-workforce/core';
import { parseCsvStream } from '@public-workforce/jurisdiction-kit';

export interface DelimitedRow {
  values: Record<string, string>;
  /**
   * Values as read that run over more than one line. A quotation mark nobody
   * closed looks like this, and then the value holds the rows after it.
   */
  multiline: string[];
  /** The row has a value beyond the last column, so its values may have shifted. */
  surplus: boolean;
  /** The row ends before the last column, as half a row does. */
  short: boolean;
}

/**
 * Read a supplied file, refusing one whose rows cannot be told apart.
 *
 * Throws when a required column is missing or named twice and when there are no
 * rows, because a file read as nothing looks the same as one with nothing in it.
 */
export async function* readDelimited(
  chunks: AsyncIterable<Uint8Array>,
  required: readonly string[],
  what: string,
): AsyncGenerator<DelimitedRow> {
  let header: string[] | null = null;
  let rows = 0;
  for await (const row of parseCsvStream(anyLineEnding(chunks))) {
    if (header === null) {
      if (row.some((value) => value.includes('\n')))
        throw new Error(`the header of ${what} runs over several lines`);
      const names = row.map((value) => collapseWhitespace(value));
      const absent = required.filter((column) => !names.includes(column));
      if (absent.length > 0) throw new Error(`${what} has no ${absent.join(', ')} column`);
      const repeated = required.filter(
        (column) => names.indexOf(column) !== names.lastIndexOf(column),
      );
      if (repeated.length > 0)
        throw new Error(`${what} has more than one ${repeated.join(', ')} column`);
      header = names;
      continue;
    }
    rows += 1;
    const values: Record<string, string> = {};
    for (const [index, name] of header.entries())
      values[name] = collapseWhitespace(row[index] ?? '');
    yield {
      values,
      multiline: row.filter((value) => value.includes('\n')),
      short: row.length < header.length,
      surplus: row.slice(header.length).some((value) => value.trim().length > 0),
    };
  }
  if (rows === 0) throw new Error(`${what} has no rows`);
}

/**
 * Old Mac files end a line with a carriage return alone, which the reader drops.
 * One with no line feed after it becomes a line feed.
 */
async function* anyLineEnding(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let heldBack = false;
  for await (const chunk of chunks) {
    if (chunk.length === 0) continue;
    // A chunk can end between the two halves of a Windows line ending.
    const bytes: Uint8Array = new Uint8Array(chunk.length + (heldBack ? 1 : 0));
    bytes.set(chunk, heldBack ? 1 : 0);
    if (heldBack) bytes[0] = 13;
    for (let at = bytes.indexOf(13); at !== -1; at = bytes.indexOf(13, at + 1))
      if (at + 1 < bytes.length && bytes[at + 1] !== 10) bytes[at] = 10;
    heldBack = bytes[bytes.length - 1] === 13;
    yield heldBack ? bytes.subarray(0, -1) : bytes;
  }
}
