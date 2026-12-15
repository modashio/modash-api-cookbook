import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { emailsIn } from '../src/emails.js';
import { reportProfileSchema } from '../src/modash/responses.js';

const emailsOf = (value: string) => emailsIn(reportProfileSchema.parse({ contacts: [{ type: 'email', value }] }));

/** A small seeded random generator, so every run tests the same values. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LOCAL_PARTS = [
  'hello',
  'first.last+tag',
  "o'brien",
  'renée',
  'josé',
  'zoë.k',
  'मनोज',
  'राहुल.शर्मा',
  'สมชาย',
  'محمد',
  'иван.петров',
  '王伟',
  'たなか',
  'ana_maria',
  'x',
];
const DOMAINS = ['example.com', 'example.org', 'example.net', 'mail.example.org', 'bücher.example', 'пример.example'];
/** Things written inside or onto a local part: a symbol, an arrow, a joiner, a keycap, a flag. */
const GLUE = ['\u2665', '\u2192', '\u00A9', '\u200D', '\u200C', '#\uFE0F\u20E3', '\u{1F1FA}\u{1F1F8}', '\u{1F468}\u200D\u{1F4BB}', '=', "'", '#', '~'];
const LABELS = ['', '', 'Email:', 'E-mail: ', 'Contact (business): ', 'mailto:', '\u{1F4E7}', '✉️', 'Mail→', '1️⃣ ', 'Business email\u{1F449}', 'sales:', 'संपर्क: ', 'อีเมล: ', '#\uFE0F\u20E3', '*\uFE0F\u20E3 ', '\u{1F1FA}\u{1F1F8} ', '\u{1F468}\u200D\u{1F4BB}', '\u200F'];
const SEPARATORS = [', ', ';', ' / ', '|', ' ', ' and ', ' Work: ', '\u200B'];
const WORDS = ['two', 'john', 'see my website', 'DM me', 'नमस्ते', 'สวัสดี', 'привет', '联系'];
const WRAPS: [string, string][] = [
  ['', ''],
  ['', ''],
  ['<', '>'],
  ['(', ')'],
  ["'", "'"],
  ['"', '"'],
  ['\u201C', '\u201D'],
  ['\u2018', '\u2019'],
  ['\u00AB', '\u00BB'],
  ['', '.'],
];

/** One contact value as a profile might hold it: a label, then addresses and words, in any script, NFC or NFD. */
function contactValue(random: () => number): string {
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    assert.ok(item !== undefined);
    return item;
  };
  const parts = Array.from({ length: 1 + Math.floor(random() * 3) }, () => {
    if (random() < 0.15) {
      // A symbol, joiner or mark inside the local part, as in "me♥you@example.com".
      return `${pick(LOCAL_PARTS)}${pick(GLUE)}${pick(LOCAL_PARTS)}@${pick(DOMAINS)}`;
    }
    if (random() < 0.25) {
      // A word written straight onto an address, as in "two words@example.com".
      return random() < 0.5 ? pick(WORDS) : `${pick(WORDS)} ${pick(LOCAL_PARTS)}@${pick(DOMAINS)}`;
    }
    const [open, close] = pick(WRAPS);
    return `${open}${pick(LOCAL_PARTS)}@${pick(DOMAINS)}${close}`;
  });
  const value = `${pick(LABELS)}${parts.join(pick(SEPARATORS))}`;
  return random() < 0.4 ? value.normalize('NFD') : value;
}

/** Characters that can sit inside an address: the parser's own local part, the "@" and the domain. */
const INSIDE = /[\p{L}\p{M}\p{N}.!#$%&'*+=?^_`{}~@-]/u;

/** Each opening quote mark and the mark that closes it. */
const QUOTE_PAIRS: Record<string, string> = { "'": "'", '"': '"', '\u201C': '\u201D', '\u2018': '\u2019', '\u00AB': '\u00BB' };

/** A run of emoji, arrows, keycaps and invisible characters, which may open a value as a label. */
const LEADING_SYMBOLS = /^(?:\p{Cf}|\p{So}\p{M}*|[←-⇿]|[\p{N}#*]️?⃣|\s)*$/u;

/** Whether `address` is in `value` whole: after NFC and in lower case, with no address character on either side. */
function appearsWhole(address: string, value: string): boolean {
  const text = value.normalize('NFC').toLowerCase();
  for (let at = text.indexOf(address); at !== -1; at = text.indexOf(address, at + 1)) {
    let prefix = text.slice(0, at);
    let rest = text.slice(at + address.length);
    // A pair of quote marks around the address wraps it: the test looks outside the pair.
    const close = QUOTE_PAIRS[prefix.at(-1) ?? ''];
    if (close !== undefined && rest.at(0) === close) {
      prefix = prefix.slice(0, -1);
      rest = rest.slice(1);
    }
    // A mark after a letter is part of the letter. After anything else, such as ":" or an emoji, it is not.
    const before = prefix.replace(/([^\p{L}\p{N}])\p{M}+$/u, '$1').at(-1) ?? '';
    const startsClean = LEADING_SYMBOLS.test(prefix) || (!INSIDE.test(before) && !/[\p{So}←-⇿⃣]/u.test(before));
    // A full stop ends a sentence only when no letter or digit follows it; otherwise the domain was cut.
    const endsClean = !INSIDE.test(rest.at(0) ?? '') || (rest.at(0) === '.' && !/[\p{L}\p{N}]/u.test(rest.at(1) ?? ''));
    if (startsClean && endsClean) {
      return true;
    }
  }
  return false;
}

describe('every address read from a value is in it whole', () => {
  it('reads a Hindi address and an accent written as a separate mark whole, and never cuts them short', () => {
    assert.deepEqual(emailsOf('मनोज@example.org').emails, ['मनोज@example.org']);
    assert.deepEqual(emailsOf('renée@example.net'.normalize('NFD')).emails, ['renée@example.net']);
    assert.deepEqual(emailsOf('Zoë.k@example.com'.normalize('NFD')).emails, ['zoë.k@example.com']);
    assert.deepEqual(emailsOf('josé@example.com'.normalize('NFD')).emails, ['josé@example.com']);
    assert.deepEqual(emailsOf('✉️me@example.com').emails, ['me@example.com']);
    assert.deepEqual(emailsOf('1️⃣ me@example.com').emails, ['me@example.com']);
  });

  it('takes no address that starts with a mark a spreadsheet reads as a formula', () => {
    for (const value of ['-sales@example.com', '+info@example.com', '=x@example.com', 'a@-example.com']) {
      assert.deepEqual(emailsOf(value), { emails: [], notAnEmail: 1, unreadableContacts: 0 }, value);
    }
  });

  it('takes no address whose lower case is not what was written, such as one with a dotted capital I', () => {
    assert.deepEqual(emailsOf('\u0130nfo@example.com'), { emails: [], notAnEmail: 1, unreadableContacts: 0 });
    assert.deepEqual(emailsOf('Info@Example.com').emails, ['info@example.com']);
  });

  it('takes no address with a dot at the edge of its local part, two dots in a row, a hyphen at the edge of a domain label, or a one-letter top-level domain', () => {
    for (const value of ['.a@example.com', 'a.@example.com', 'a..b@example.com', '.a..b.@example.com', 'a@ex.-com', 'a@ex-.com', 'a@-ex.com', 'a@example.c', 'a@example.1']) {
      assert.deepEqual(emailsOf(value), { emails: [], notAnEmail: 1, unreadableContacts: 0 }, value);
    }
    for (const value of ['first.last@example.com', 'a@mail-1.example.org', 'a@example.xn--zckzah', 'a@bücher.example']) {
      assert.deepEqual(emailsOf(value).emails, [value], value);
    }
  });

  it('reads a symbol or an arrow as the end of a label only at the start of the value or before a space', () => {
    for (const value of ['me\u2665you@example.com', 'a\u2192b@example.com', 'x\u00A9y@example.com', 'Mail\u2192me@example.com', 'Business email\u{1F449}me@example.com']) {
      assert.deepEqual(emailsOf(value), { emails: [], notAnEmail: 1, unreadableContacts: 0 }, value);
    }
    assert.deepEqual(emailsOf('Mail\u2192 me@example.com').emails, ['me@example.com']);
    assert.deepEqual(emailsOf('sales:info@example.com').emails, ['info@example.com']);
  });

  it('reads an address inside curly or angle quote marks, as a phone writes them', () => {
    for (const value of ['\u201Cme@example.com\u201D', '\u2018me@example.com\u2019', '\u00ABme@example.com\u00BB', '"me@example.com"']) {
      assert.deepEqual(emailsOf(value).emails, ['me@example.com'], value);
    }
  });

  it('drops a keycap label and a stray mark after a label, and never keeps a joiner from inside an address', () => {
    assert.deepEqual(emailsOf('#\uFE0F\u20E3me@example.com').emails, ['me@example.com']);
    assert.deepEqual(emailsOf('*\uFE0F\u20E3 me@example.com').emails, ['me@example.com']);
    assert.deepEqual(emailsOf('Email:\u0301me@example.com').emails, ['me@example.com']);
    assert.deepEqual(emailsOf('\u200Fme@example.com').emails, ['me@example.com']);
    for (const value of ['me\u200Dyou@example.com', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645@example.com']) {
      assert.deepEqual(emailsOf(value).emails, [], value);
    }
  });

  it('holds for 600 generated values in many scripts, with labels, separators, wrapping, NFC and NFD', () => {
    const random = seeded(20261209);
    let read = 0;
    for (let i = 0; i < 600; i += 1) {
      const value = contactValue(random);
      const { emails } = emailsOf(value);
      read += emails.length;
      for (const address of emails) {
        assert.ok(appearsWhole(address, value), `"${address}" is not whole in "${value}"`);
      }
    }
    // The rule would hold for a parser that reads nothing, so the values must also give addresses.
    assert.ok(read > 300, `only ${read} addresses read`);
  });
});
