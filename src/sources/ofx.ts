import type { Row } from "../data.ts";
import { pad, stampFrom } from "../time.ts";
import { decode } from "./feed.ts";

/** Whether text is an OFX or QFX file: version 1 starts with its `OFXHEADER:` lines, version 2 is XML with an `OFX` root. */
export function isOFX(text: string): boolean {
  return /^OFXHEADER\s*:/i.test(text) || /^(?:<\?[^>]*\?>\s*)*<OFX>/i.test(text);
}

/** An OFX date: `YYYYMMDD`, then `HHMMSS.XXX` in part or none, then `[-5:EST]`, an offset in hours (`-3.5`, `+5.75`) and the zone's name, or none. */
const OFX_DATE = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?(?:\.\d+)?)?\s*(?:\[\s*([+-]?)(\d{1,2}(?:\.\d+)?)(?::[^\]]*)?\])?$/;

/**
 * An OFX date as a stamp, as an ISO time with that offset reads (see stampFrom): `20261119120000[-5:EST]`
 * is `2026-11-19T12:00-05:00`. With no offset its clock is floating, as an ISO time with none is.
 * Undefined when it isn't one.
 */
function ofxStamp(text: string): string | undefined {
  const m = OFX_DATE.exec(text);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, , sign, hours] = m;
  if (h === undefined) return stampFrom(`${y}-${mo}-${d}`);
  const minutes = hours === undefined ? undefined : Math.round(Number(hours) * 60);
  const offset = minutes === undefined ? "" : `${sign === "-" ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  return stampFrom(`${y}-${mo}-${d}T${h}:${mi}${offset}`);
}

/**
 * The transactions (`STMTTRN`) of an OFX or QFX file, one row each, by their tags: version 1's
 * SGML, whose tags with a value have no end tag, and version 2's XML alike. A tag inside a
 * transaction's own groups (`PAYEE`, `CURRENCY`) is a column too, the first of a name kept. Values
 * have their entities decoded and their spaces trimmed; a date tag (`DTPOSTED`, `DTUSER`) holds a
 * stamp. A transaction with no end tag ends where the next one or the list starts or ends. Text
 * that isn't OFX, or a file that ends before its `</OFX>`, is an error: a file cut short would give
 * its last transaction as far as it got, a row that a whole export of it later adds again.
 */
export function parseOFX(text: string): Row[] {
  if (!isOFX(text.trimStart())) throw new Error("it isn't an OFX file");
  if (!/<\/OFX>/i.test(text)) throw new Error("it ends before </OFX>, so it may be cut short");
  const rows: Row[] = [];
  let row: Row | undefined;
  const end = () => {
    if (row) rows.push(row);
    row = undefined;
  };
  // Each tag and the text up to the next one: one pass, nothing that backtracks.
  for (const [, close, tag, after] of text.matchAll(/<(\/?)([A-Za-z0-9_.]+)>([^<]*)/g)) {
    const name = tag.toUpperCase();
    if (name === "STMTTRN") {
      end();
      if (!close) row = {};
    } else if (name.endsWith("TRANLIST") && close) end();
    else if (row && !close && !Object.hasOwn(row, name)) {
      const value = decode(after).trim();
      if (value !== "") row[name] = name.startsWith("DT") ? ofxStamp(value) ?? value : value;
    }
  }
  end();
  return rows;
}
