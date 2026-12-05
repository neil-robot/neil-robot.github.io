/**
 * Neil Robot: the educators' waitlist.
 *
 * A Google Apps Script web app, bound to the Google Sheet that holds the list. It
 *   - stores each sign-up from the site's form in the "Waitlist" sheet, then the optional
 *     answers the form asks for next (doPost),
 *   - sends a short welcome email with an unsubscribe link,
 *   - unsubscribes people from the site's unsubscribe page, which that link opens (doPost),
 *   - sends the monthly update written in the "Updates" sheet (sendUpdate, run by hand).
 *
 * The "Waitlist" sheet doubles as the CRM: set each person's status, and keep notes.
 * Setup and use: waitlist/README.md.
 */

// The script can open the sheet it is bound to, and none of the account's other files.
/** @OnlyCurrentDoc */

// ------------------------------------------------------------------ settings

const SETTINGS = {
  // The site. The emails link to it, and to its unsubscribe page, unsubscribe.html.
  siteUrl: 'https://neil-robot.github.io',
  // The sender's name: a person's, so that the emails read as notes from a person.
  fromName: 'Michael from Neil Robot',
  // Replies go here. Empty: replies go to the Google account that runs this script.
  replyTo: '',
  // How the welcome email is signed, above the site's name and address.
  signature: 'Michael Navat',
  sendWelcome: true,
  // Abuse limits. Consumer Google accounts can send about 100 emails a day from a script.
  maxSignupsPerHour: 60,
  maxWelcomesPerDay: 50,
  // Forms sent faster than this after the page loaded are treated as bots. The first step
  // is one field, which a person with autofill can send in about two seconds.
  minFillMs: 2000,
};

const WAITLIST = 'Waitlist';
const UPDATES = 'Updates';

const COLUMNS = [
  'created_at', 'email', 'name', 'institution', 'role', 'students',
  'spike_kits', 'also_has', 'teach', 'call_ok', 'consent', 'consent_text', 'page',
  'status', 'notes', 'last_contact', 'welcome_sent_at', 'last_update',
  'unsubscribed_at', 'token',
];
const UPDATE_COLUMNS = ['id', 'subject', 'body', 'sent_at', 'sent_count'];

const STATUSES = [
  'new', 'contacted', 'call booked', 'interviewed', 'pilot', 'customer',
  'not a fit', 'unsubscribed',
];

// The form's two steps, each field with the longest value kept. Longer input is cut.
// The first puts the person on the list; the second, optional, fills in the rest of the row.
const JOIN_FIELDS = { email: 254, consent: 3, consent_text: 400, page: 300 };
const PROFILE_FIELDS = {
  name: 120, role: 80, institution: 200, students: 40, spike_kits: 40, also_has: 200,
  teach: 2000, call_ok: 3,
};
// How long the second step can be sent after the first, in seconds. The cache keeps
// 6 hours at most.
const PROFILE_KEY_SECONDS = 6 * 60 * 60;

// --------------------------------------------------------------- run once

/** Creates the two sheets, their headers and the status drop-down. Run it once. */
function setup() {
  ownerOnly_();
  const book = SpreadsheetApp.getActive();

  const list = book.getSheetByName(WAITLIST) || book.insertSheet(WAITLIST);
  if (list.getLastRow() === 0) list.appendRow(COLUMNS);
  list.setFrozenRows(1);
  list.getRange(1, 1, 1, COLUMNS.length).setFontWeight('bold');
  const statusLetter = columnLetter_(COLUMNS.indexOf('status') + 1);
  list.getRange(statusLetter + '2:' + statusLetter).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).build());

  const updates = book.getSheetByName(UPDATES) || book.insertSheet(UPDATES);
  if (updates.getLastRow() === 0) updates.appendRow(UPDATE_COLUMNS);
  updates.setFrozenRows(1);
  updates.getRange(1, 1, 1, UPDATE_COLUMNS.length).setFontWeight('bold');
}

// ------------------------------------------------------------- web app

/**
 * Receives the site's form, in two steps, and its unsubscribe page. Answers with JSON:
 * {ok: true, emailed, key} for the form's first step, {ok: true} for the second,
 * {ok: true, unsubscribed} for the unsubscribe page, or {ok: false, error}.
 */
function doPost(e) {
  try {
    const p = (e && e.parameter) || {};
    if (p.action === 'unsubscribe') {
      return json_({ ok: true, unsubscribed: unsubscribe_(String(p.token || '').trim().slice(0, 64)) });
    }
    if (p.step === 'profile') return json_(saveProfile_(p));

    // Bots fill in the hidden field. Tell them it worked, and store nothing.
    if (p.website) return json_({ ok: true, emailed: false, key: '' });
    if (Number(p.elapsed_ms || 0) < SETTINGS.minFillMs) return json_({ ok: false, error: 'too_fast' });
    if (!withinHourlyLimit_()) return json_({ ok: false, error: 'busy' });

    const entry = clean_(p, JOIN_FIELDS);
    if (!entry.email) return json_({ ok: false, error: 'missing' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry.email)) return json_({ ok: false, error: 'email' });
    if (entry.consent !== 'yes') return json_({ ok: false, error: 'consent' });

    const emailed = withLock_(function () { return join_(entry); });
    return json_({ ok: true, emailed: emailed, key: profileKey_(entry.email) });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server' });
  }
}

/**
 * Answers a visit to the web app's URL, to show that it runs. The unsubscribe link in the
 * emails opens the site's page instead: Google's own web app pages fail for people who are
 * signed in to more than one Google account, while the site's requests reach it anonymously.
 */
function doGet() {
  return json_({ ok: true, service: 'neil-waitlist' });
}

/**
 * Unsubscribes the person with this token, the one in their emails' unsubscribe link.
 * Returns true if the token matched someone.
 */
function unsubscribe_(token) {
  if (!token) return false;
  return withLock_(function () {
    const sheet = sheet_(WAITLIST);
    const rows = sheet.getDataRange().getValues();
    const col = columns_(rows[0]);
    for (let i = 1; i < rows.length; i++) {
      if (String(rows[i][col.token]) === String(token)) {
        sheet.getRange(i + 1, col.status + 1).setValue('unsubscribed');
        sheet.getRange(i + 1, col.unsubscribed_at + 1).setValue(new Date());
        return true;
      }
    }
    return false;
  });
}

// ------------------------------------------------------- monthly update

/**
 * Sends the first row of the "Updates" sheet that has no sent_at yet to everyone who
 * is subscribed. Run it from the editor. If the daily email quota runs out, run it again
 * the next day: people who already got this update are skipped.
 *
 * In the body, {name} becomes the person's name, or "there" for people who didn't give one,
 * as in "Hi {name},". Each email ends with an unsubscribe link.
 */
function sendUpdate() {
  ownerOnly_();
  const updates = sheet_(UPDATES);
  const ups = updates.getDataRange().getValues();
  const u = columns_(ups[0]);
  let r = -1;
  for (let i = 1; i < ups.length; i++) {
    if (ups[i][u.subject] && ups[i][u.body] && !ups[i][u.sent_at]) { r = i; break; }
  }
  if (r < 0) { console.log('Nothing to send. Add a row to "Updates" with an id, a subject and a body.'); return; }
  const id = String(ups[r][u.id] || 'update-' + r);
  const subject = String(ups[r][u.subject]);
  const body = String(ups[r][u.body]);

  const sheet = sheet_(WAITLIST);
  const rows = sheet.getDataRange().getValues();
  const c = columns_(rows[0]);
  let sent = 0;
  let waiting = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row[c.status] === 'unsubscribed' || row[c.consent] !== 'yes') continue;
    if (String(row[c.last_update]) === id) continue;
    if (MailApp.getRemainingDailyQuota() < 1) { waiting++; continue; }
    send_(row[c.email], subject,
      body.replace(/\{name\}/g, String(row[c.name] || 'there')) + '\n' + updateFooter_(row[c.token]));
    sheet.getRange(i + 1, c.last_update + 1).setValue(id);
    sheet.getRange(i + 1, c.last_contact + 1).setValue(new Date());
    sent++;
  }
  updates.getRange(r + 1, u.sent_count + 1).setValue(Number(ups[r][u.sent_count] || 0) + sent);
  if (!waiting) updates.getRange(r + 1, u.sent_at + 1).setValue(new Date());
  console.log('Sent ' + sent + '. ' + (waiting ? waiting + ' left for tomorrow: the daily quota ran out.' : 'Everyone has it.'));
}

/**
 * Sends the welcome email, to check how it reads: to the address in the script property
 * testEmail (Project Settings → Script properties), or else to this account's own address.
 * Gmail picks the tab, Primary or Promotions, for each recipient, so to see what a
 * subscriber sees, set testEmail to another Gmail address you read.
 */
function testWelcome() {
  ownerOnly_();
  const to = PropertiesService.getScriptProperties().getProperty('testEmail')
    || Session.getActiveUser().getEmail();
  send_(to, welcomeSubject_(), welcomeBody_('test-token'));
  console.log('Sent a test welcome email to ' + to);
}

// -------------------------------------------------------------- helpers

// setup, sendUpdate and testWelcome are for the owner, in the editor, where the script runs
// as whoever is signed in. A visitor of the web app has no active user, and someone the sheet
// is shared with can open the editor too, but the script would run as them and email from
// their address, so the active user must own the sheet.
function ownerOnly_() {
  const active = Session.getActiveUser().getEmail();
  const owner = active && SpreadsheetApp.getActive().getOwner();
  if (!owner || owner.getEmail() !== active || active !== Session.getEffectiveUser().getEmail()) {
    throw new Error('Run this from the Apps Script editor, signed in as the owner of the sheet.');
  }
}

/** The first step: adds the person to the list. Returns true if it sent the welcome email. */
function join_(entry) {
  const sheet = sheet_(WAITLIST);
  const rows = sheet.getDataRange().getValues();
  const c = columns_(rows[0]);
  const now = new Date();

  const i = findRow_(rows, c, entry.email);
  if (i >= 0) {
    // Signed up before: record the new consent and keep the rest. Signing up again after
    // unsubscribing counts as new consent.
    const row = rows[i];
    Object.keys(JOIN_FIELDS).forEach(function (k) { if (k in c && entry[k]) row[c[k]] = safe_(entry[k]); });
    if (row[c.status] === 'unsubscribed') { row[c.status] = 'new'; row[c.unsubscribed_at] = ''; }
    sheet.getRange(i + 1, 1, 1, row.length).setValues([row]);
    return false;
  }

  // Built from the sheet's own header, so a sheet made by an older version still lines up.
  const row = rows[0].map(function (k) { return k in JOIN_FIELDS ? safe_(entry[k] || '') : ''; });
  row[c.created_at] = now;
  row[c.status] = 'new';
  row[c.token] = Utilities.getUuid();
  let emailed = false;
  if (SETTINGS.sendWelcome && welcomeAllowed_()) {
    send_(entry.email, welcomeSubject_(), welcomeBody_(row[c.token]));
    row[c.welcome_sent_at] = now;
    row[c.last_contact] = now;
    emailed = true;
  }
  sheet.appendRow(row);
  return emailed;
}

/**
 * The second step: the optional answers. They fill only the cells that are still empty,
 * so a later sign-up with someone's email can't change what that person already said.
 */
function saveProfile_(p) {
  const key = String(p.key || '').slice(0, 64);
  const email = key && CacheService.getScriptCache().get('profile-' + key);
  if (!email) return { ok: false, error: 'expired' };
  const answers = clean_(p, PROFILE_FIELDS);
  withLock_(function () {
    const sheet = sheet_(WAITLIST);
    const rows = sheet.getDataRange().getValues();
    const c = columns_(rows[0]);
    const i = findRow_(rows, c, email);
    if (i < 0) return;
    const row = rows[i];
    Object.keys(PROFILE_FIELDS).forEach(function (k) {
      if (k in c && answers[k] && row[c[k]] === '') row[c[k]] = safe_(answers[k]);
    });
    sheet.getRange(i + 1, 1, 1, row.length).setValues([row]);
  });
  return { ok: true };
}

// The key the second step sends back. It lets the answers reach only a row that has just
// passed the first step's checks.
function profileKey_(email) {
  const key = Utilities.getUuid();
  CacheService.getScriptCache().put('profile-' + key, email, PROFILE_KEY_SECONDS);
  return key;
}

// The index in rows of the row with this email, or -1.
function findRow_(rows, c, email) {
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][c.email]).toLowerCase() === email.toLowerCase()) return i;
  }
  return -1;
}

function welcomeSubject_() {
  return 'Thanks for joining the Neil course waitlist';
}

// Sent right after the first step, before any answers, so it can't use the person's name.
// A note from a person: no sales words and no newsletter footer, since Gmail put the first
// version, which had both, under Promotions. Its one line about unsubscribing keeps the link
// every email carries. It asks a question, because replies help the later emails reach Primary.
function welcomeBody_(token) {
  return [
    'Hi,',
    '',
    "Thanks for signing up. I'll write when the pilot of the Neil course opens and when the syllabus is ready, about once a month at most.",
    '',
    'One question, if you have a minute: what do you teach, and to whom? Just reply to this email. Your answer helps shape the course.',
    '',
    SETTINGS.signature,
    'Neil Robot, ' + SETTINGS.siteUrl,
    '',
    "Didn't sign up, or changed your mind? This link takes you off the list: " + unsubscribeUrl_(token),
  ].join('\n');
}

// The link that unsubscribes the person with this token. The token goes after the #, so it
// never reaches the site's server or its visit counts.
function unsubscribeUrl_(token) {
  return SETTINGS.siteUrl + '/unsubscribe.html#' + encodeURIComponent(token);
}

// The end of each update: why the person gets it, and the unsubscribe link.
function updateFooter_(token) {
  return [
    '',
    '--',
    "You're getting this because you joined the educators' waitlist on " + SETTINGS.siteUrl + '.',
    'Unsubscribe: ' + unsubscribeUrl_(token),
  ].join('\n');
}

function send_(to, subject, body) {
  const options = { to: to, subject: subject, body: body, name: SETTINGS.fromName };
  if (SETTINGS.replyTo) options.replyTo = SETTINGS.replyTo;
  MailApp.sendEmail(options);
}

// The fields of one step, trimmed to their longest values.
function clean_(p, fields) {
  const entry = {};
  Object.keys(fields).forEach(function (k) {
    entry[k] = String(p[k] || '').replace(/\s+/g, ' ').trim().slice(0, fields[k]);
  });
  // Keep the line breaks people typed in the free-text answer.
  if ('teach' in fields) entry.teach = String(p.teach || '').trim().slice(0, fields.teach);
  if ('email' in fields) entry.email = entry.email.toLowerCase();
  return entry;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// A value that starts with =, +, - or @ would run as a formula in the sheet.
function safe_(value) {
  const s = String(value);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function withinHourlyLimit_() {
  const cache = CacheService.getScriptCache();
  const key = 'signups-' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 3600);
  return n <= SETTINGS.maxSignupsPerHour;
}

function welcomeAllowed_() {
  if (MailApp.getRemainingDailyQuota() < 10) return false;
  const props = PropertiesService.getScriptProperties();
  const key = 'welcomes-' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMdd');
  const n = Number(props.getProperty(key) || 0);
  if (n >= SETTINGS.maxWelcomesPerDay) return false;
  props.setProperty(key, String(n + 1));
  return true;
}

function sheet_(name) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sheet) throw new Error('No sheet named "' + name + '". Run setup() first.');
  return sheet;
}

function columns_(header) {
  const c = {};
  header.forEach(function (name, i) { c[String(name)] = i; });
  return c;
}

function columnLetter_(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
