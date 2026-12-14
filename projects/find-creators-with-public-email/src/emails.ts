import { uniq } from 'lodash-es';

import type { ReportProfile } from './modash/responses.js';

/** Invisible format characters, such as a right-to-left mark. Removed only at the edges of a word: inside one they
 * can be part of the spelling, so a word that still holds one is not read as an address. */
const EDGE_FORMAT_CHARACTERS = /^\p{Cf}+|\p{Cf}+$/gu;

/** An emoji, an arrow or a keycap such as "1️⃣" or "#️⃣". */
const SYMBOL = String.raw`(?:[←-⇿]|\p{So}\p{M}*|[\p{N}#*]️?⃣)`;
const WORDS = String.raw`[\p{L}\p{M}\p{N} ()\-]*`;

/**
 * A label before the addresses, such as "Email:", "Contact (business):", "mailto:", "📧", "1️⃣ " or "Mail→ ". A colon
 * ends a label. A symbol or an arrow ends one only at the start of the value or before a space: in "me♥you@example.com"
 * it is part of what was written, so the value gives no address rather than "you@example.com". A stray mark after
 * the label goes with it.
 */
const LABEL = new RegExp(String.raw`^(?:${WORDS}:\s*|${WORDS}${SYMBOL}+\s+|${SYMBOL}+\s*)\p{M}*`, 'u');

/** Between two addresses in one value: spaces, a zero-width space, commas, semicolons, slashes and bars. */
const SEPARATORS = /[\s​,;/|]+/u;

/** Brackets around an address, such as <a@example.com>, and a full stop after it. */
const BRACKETS = /^[<([]+|[>)\].]+$/gu;

/**
 * Quote marks around an address, as a pair: straight, curly as phones write them, or angle. One quote mark alone can
 * be part of an address, so it stays.
 */
const QUOTED = /^(?:'(.+)'|"(.+)"|\u201C(.+)\u201D|\u2018(.+)\u2019|\u00AB(.+)\u00BB)$/su;

/** The address inside a pair of quote marks, or undefined when the word is not quoted. */
const unquoted = (word: string): string | undefined => QUOTED.exec(word)?.slice(1).find((inside) => inside !== undefined);

const LOCAL_WORD = String.raw`[\p{L}\p{M}\p{N}!#$%&'*+=?^_\u0060{}~-]+`;
const LABEL_PART = String.raw`[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?`;
/** A top-level domain: two or more letters, or a punycode one such as xn--p1ai. */
const TOP_LEVEL = String.raw`(?:[\p{L}\p{M}]{2,}|xn--[\p{L}\p{N}-]+)`;

/**
 * One address: a local part of letters, digits and the marks addresses use, with single dots between them, one "@",
 * and a domain of labels split by dots, each of letters, digits and inner hyphens, ending in a top-level domain of two
 * or more letters. It checks the form only, not that mail gets there. One that starts with "=", "+" or "-" is refused:
 * the contact list would have to change it, so that a spreadsheet does not run it as a formula.
 */
const ADDRESS = new RegExp(String.raw`^(?![=+-])${LOCAL_WORD}(?:\.${LOCAL_WORD})*@(?:${LABEL_PART}\.)+${TOP_LEVEL}$`, 'u');

/** One word of a value as an address in lower case, or undefined when it is not one whole address. */
function addressIn(word: string): string | undefined {
  const bracketed = word.replace(BRACKETS, '');
  const bare = (unquoted(bracketed)?.replace(BRACKETS, '') ?? bracketed).replace(/(@[^?]*)\?.*$/u, '$1');
  const lower = bare.toLowerCase();
  // Some letters grow in lower case, such as "İ", which becomes "i" and a dot above: that is no longer what was written.
  if (lower.length !== bare.length) {
    return undefined;
  }
  return ADDRESS.test(lower) ? lower : undefined;
}

/**
 * The addresses in one contact value, or none when any word of it is not a whole address. "two words@example.com"
 * gives none: a missing address is better than a wrong one that looks right.
 */
function addressesIn(value: string): string[] {
  // NFC first: an accent typed as a separate mark becomes one letter, so one address is never read two ways.
  const words = value
    .normalize('NFC')
    .replace(EDGE_FORMAT_CHARACTERS, '')
    .trim()
    .replace(LABEL, '')
    .split(SEPARATORS)
    .map((word) => word.replace(EDGE_FORMAT_CHARACTERS, ''))
    .filter((word) => word !== '');
  const addresses = words.map(addressIn);
  return addresses.every((address) => address !== undefined) ? addresses.filter((address) => address !== undefined) : [];
}

interface ReportEmails {
  /** Each address the report lists, once, in the order listed. Lower case, so one inbox written two ways is one row. */
  emails: string[];
  /** Email contacts whose value is not one or more whole addresses, such as a sentence. Nothing is taken from them. */
  notAnEmail: number;
  /** Contacts the tool could not read, such as one with no type. They are left out. */
  unreadableContacts: number;
}

export function emailsIn(report: ReportProfile): ReportEmails {
  const found = report.contacts.map(({ value }) => addressesIn(value));
  return { emails: uniq(found.flat()), notAnEmail: found.filter((addresses) => addresses.length === 0).length, unreadableContacts: report.unreadableContacts };
}

export const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1);
