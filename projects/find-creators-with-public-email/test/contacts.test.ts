import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildContactList, largestFollowing, platformsOf } from '../src/contact-list.js';
import { contactsCsv, csvCell } from '../src/csv.js';
import { emailsIn } from '../src/emails.js';
import { reportProfileSchema } from '../src/modash/responses.js';
import { creator } from './fakes.js';

describe('addresses in a report', () => {
  it('reads each email contact once, trimmed and in lower case, and counts a value that is not an address', () => {
    const report = {
      contacts: [
        { type: 'email', value: ' Hello@Example.com ' },
        { type: 'email', value: 'hello@example.com' },
        { type: 'email', value: 'see my website' },
        { type: 'email', value: 'two@words@example.com' },
        { type: 'email', value: 'team@example.com' },
      ],
    };
    assert.deepEqual(emailsIn(reportProfileSchema.parse(report)), { emails: ['hello@example.com', 'team@example.com'], notAnEmail: 2, unreadableContacts: 0 });
  });

  const emailsOf = (...values: unknown[]) => emailsIn(reportProfileSchema.parse({ contacts: values.map((value) => ({ type: 'email', value })) }));

  it('reads an address out of the text around it, and an address written in two ways is one address', () => {
    const read = emailsOf('mailto:hello@example.com', 'trail@example.com.', '<angle@example.com>', 'zw@example.com\u200b', 'Email: biz@example.com', 'hello@example.com', 'ZW@example.com');
    assert.deepEqual(read.emails, ['hello@example.com', 'trail@example.com', 'angle@example.com', 'zw@example.com', 'biz@example.com']);
    assert.equal(read.notAnEmail, 0);
  });

  it('reads two addresses in one value, and counts a value as not an address only when it holds none', () => {
    assert.deepEqual(emailsOf('a@example.com, c@example.com', 'd@example.com;e@example.com', 'call me', 'x@y', 'a<b@example.com').emails, ['a@example.com', 'c@example.com', 'd@example.com', 'e@example.com']);
    assert.equal(emailsOf('call me', 'x@y', 'a@example.com').notAnEmail, 2);
  });

  it('keeps nothing from a value it cannot read as whole addresses, rather than guess one', () => {
    for (const value of ['two words@example.com', 'john smith@example.com', 'com,ma@example.com', '"john doe"@example.com', 'a<b@example.com']) {
      assert.deepEqual(emailsOf(value), { emails: [], notAnEmail: 1, unreadableContacts: 0 }, value);
    }
  });

  it('reads an address after a label, an emoji or an arrow, and lists split by a slash or a bar', () => {
    const cases: [string, string[]][] = [
      ['\u{1F4E7}me@example.com', ['me@example.com']],
      ['✉️me@example.com', ['me@example.com']],
      ['Mail→ me@example.com', ['me@example.com']],
      ['Email:biz@example.com', ['biz@example.com']],
      ['E-mail:biz@example.com', ['biz@example.com']],
      ['Contact (business): biz@example.com', ['biz@example.com']],
      ['a@example.com/c@example.com', ['a@example.com', 'c@example.com']],
      ['a@example.com|c@example.com', ['a@example.com', 'c@example.com']],
      ['mailto:a@example.com?subject=hi', ['a@example.com']],
      ['first.last+tag@Mail.Example.ORG', ['first.last+tag@mail.example.org']],
      ["o'brien@example.com", ["o'brien@example.com"]],
      ["'quoted@example.com'", ['quoted@example.com']],
      ['user@example.com)', ['user@example.com']],
    ];
    for (const [value, emails] of cases) {
      assert.deepEqual(emailsOf(value).emails, emails, value);
    }
  });

  it('reads an email contact whatever the case of its type, and counts a contact it cannot read', () => {
    const report = reportProfileSchema.parse({
      contacts: [{ type: 'EMAIL', value: 'upper@example.com' }, { type: 'email', value: 42 }, { value: 'no-type@example.com' }, 'text', { type: 'phone', value: 1 }],
    });
    assert.deepEqual(emailsIn(report), { emails: ['upper@example.com'], notAnEmail: 0, unreadableContacts: 3 });
    assert.deepEqual(reportProfileSchema.parse(report), report);
  });

  it('gives no addresses for a report that lists none', () => {
    assert.deepEqual(emailsIn(reportProfileSchema.parse({ contacts: [] })), { emails: [], notAnEmail: 0, unreadableContacts: 0 });
  });
});

describe('the contact list', () => {
  const baker = creator('1', ['baker@example.com'], { username: 'example_baker', followers: 300000 });
  const bakerTikTok = creator('2', ['baker@example.com'], { platform: 'tiktok', username: 'example_baker', followers: 250000 });

  it('makes one row of an address listed on two platforms, with both accounts on it', () => {
    const [row, ...rest] = buildContactList([baker, bakerTikTok]);
    assert.deepEqual(rest, []);
    assert.equal(row?.email, 'baker@example.com');
    assert.deepEqual(row && platformsOf(row), ['instagram', 'tiktok']);
    assert.equal(row && largestFollowing(row), 300000);
    assert.deepEqual(row?.check, []);
  });

  it('asks for a check when two accounts on one platform list the address, or the accounts go by different handles', () => {
    const shared = buildContactList([creator('1', ['team@example.com']), creator('2', ['team@example.com'])]);
    assert.deepEqual(shared[0]?.check, ['listed by 2 instagram accounts']);
    const renamed = buildContactList([creator('1', ['team@example.com']), creator('2', ['team@example.com'], { platform: 'youtube', username: 'example_other' })]);
    assert.deepEqual(renamed[0]?.check, ['listed by accounts with different handles']);
  });

  it('compares handles only between accounts that have one', () => {
    const noHandle = buildContactList([creator('1', ['chef@example.com'], { username: 'example_chef' }), creator('UC1', ['chef@example.com'], { platform: 'youtube', username: null })]);
    assert.deepEqual(noHandle[0]?.check, []);
  });

  it('leaves out a creator with no report, or a report that lists no email, and keeps the order addresses were found in', () => {
    const list = buildContactList([creator('1', null), creator('2', []), creator('3', ['b@example.com', 'a@example.com'])]);
    assert.deepEqual(list.map(({ email }) => email), ['b@example.com', 'a@example.com']);
  });
});

describe('the CSV file', () => {
  it('quotes a cell with a comma or a quote mark, and keeps a spreadsheet from reading a cell as a formula', () => {
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a, b'), '"a, b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
    assert.equal(csvCell('@example'), "'@example");
    // A valid address can start with "-", "+" or "=", which a spreadsheet reads as a formula, so it keeps the guard too.
    assert.equal(csvCell('-dash@example.com'), "'-dash@example.com");
  });

  it('writes a header and one row per address', () => {
    const csv = contactsCsv(buildContactList([creator('1', ['a@example.com'], { url: 'https://www.instagram.com/example_1/', followers: 1000 })]), 30);
    assert.equal(
      csv,
      'email,domain,platforms,accounts,profile_urls,largest_following,check,source,captured_on,delete_by\n' +
        'a@example.com,example.com,instagram,instagram @example_1,https://www.instagram.com/example_1/,1000,,Modash API profile report,2026-01-10,2026-02-09\n',
    );
  });
});

describe('profile links in the contact list', () => {
  it('keeps one link per account, in the order of the accounts, with "none" for an account that has no link', () => {
    const csv = contactsCsv(
      buildContactList([
        creator('1', ['shared@example.com'], { platform: 'instagram', url: null }),
        creator('2', ['shared@example.com'], { platform: 'tiktok', url: 'https://www.tiktok.com/@example_2' }),
      ]),
      30,
    );
    assert.match(csv.split('\n')[1] ?? '', /,instagram @example_1; tiktok @example_2,none https:\/\/www\.tiktok\.com\/@example_2,/);
  });
});
