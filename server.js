import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToServer } from 'node:timers/promises';

const directory = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || 'data';
const databasePath = join(directory, 'digits.sqlite');
const adminKey = process.env.ADMIN_KEY;
const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_ID);
const maxExportFailures = 5;
const exportAttemptWindow = 15 * 60 * 1000;
const maxExportCooldown = 24 * 60 * 60 * 1000;
const exportHistoryWindow = 24 * 60 * 60 * 1000;
const downloadTickets = new Map();
const downloadTicketLifetime = 120_000;
mkdirSync(directory, { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS samples (
    id TEXT PRIMARY KEY, digit INTEGER NOT NULL,
    nickname TEXT NOT NULL, source TEXT NOT NULL, created TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE, pixels BLOB NOT NULL,
    hand TEXT CHECK (hand IN ('left', 'right')),
    consent_accepted INTEGER CHECK (consent_accepted = 1),
    owner_hash TEXT
  );
  CREATE INDEX IF NOT EXISTS samples_by_exact_nickname ON samples(nickname COLLATE BINARY);
  CREATE INDEX IF NOT EXISTS samples_by_digit_and_date ON samples(digit, created DESC, id DESC);
  CREATE TABLE IF NOT EXISTS contributor_profiles (
    owner_hash TEXT PRIMARY KEY, nickname TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS export_attempts (
    client TEXT PRIMARY KEY, failures INTEGER NOT NULL, expires INTEGER NOT NULL,
    lockouts INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS export_attempts_by_expiry ON export_attempts(expires);
`);

db.exec('BEGIN IMMEDIATE');
const columns = db.prepare('PRAGMA table_info(samples)').all();
if (!columns.some(column => column.name === 'hand')) {
  db.exec("ALTER TABLE samples ADD COLUMN hand TEXT CHECK (hand IN ('left', 'right'))");
}
if (!columns.some(column => column.name === 'consent_accepted')) {
  db.exec('ALTER TABLE samples ADD COLUMN consent_accepted INTEGER CHECK (consent_accepted = 1)');
}
if (!columns.some(column => column.name === 'owner_hash')) {
  db.exec('ALTER TABLE samples ADD COLUMN owner_hash TEXT');
}
db.exec('CREATE INDEX IF NOT EXISTS samples_by_owner ON samples(owner_hash) WHERE owner_hash IS NOT NULL');
if (!db.prepare('PRAGMA table_info(export_attempts)').all().some(column => column.name === 'lockouts')) {
  db.exec('ALTER TABLE export_attempts ADD COLUMN lockouts INTEGER NOT NULL DEFAULT 0');
  db.prepare('UPDATE export_attempts SET lockouts = 1 WHERE failures >= ?').run(maxExportFailures);
}
db.exec('COMMIT');

// Older databases require a value in the retired column. Zero marks a sample collected without rounds.
const hasLegacyRound = columns.some(column => column.name === 'round');
const insertSample = db.prepare(`
  INSERT INTO samples (id, ${hasLegacyRound ? 'round, ' : ''}digit, nickname, hand, consent_accepted, source, created, fingerprint, pixels, owner_hash)
  VALUES (?, ${hasLegacyRound ? '0, ' : ''}?, ?, ?, 1, ?, ?, ?, ?, ?)
`);
const findProfile = db.prepare('SELECT nickname FROM contributor_profiles WHERE owner_hash = ?');

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/favicon.png', ['favicon.png', 'image/png']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/translations.js', ['translations.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const problem = (res, status, code, error) => json(res, status, { code, error });
const digest = value => createHash('sha256').update(value).digest();
const validNickname = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _'-]{0,23}$/u.test(value);
const validOwnerToken = value => typeof value === 'string' && /^[\da-f]{64}$/.test(value);
const sameKey = value => Boolean(adminKey && typeof value === 'string' &&
  timingSafeEqual(digest(value), digest(adminKey)));

function pngChunk(name, data) {
  const body = Buffer.concat([Buffer.from(name), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function png(pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(28, 0);
  header.writeUInt32BE(28, 4);
  header[8] = 8;
  const rows = Buffer.alloc(28 * 29);
  for (let y = 0; y < 28; y++) rows.set(pixels.subarray(y * 28, y * 28 + 28), y * 29 + 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function* zip(files) {
  const index = [];
  let offset = 0;
  let count = 0;
  for (const [path, data] of files) {
    const name = Buffer.from(path);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    index.push(entry, name);
    offset += local.length + name.length + data.length;
    count++;
    yield Buffer.concat([local, name, data]);
    if (count % 64 === 0) await yieldToServer();
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(index.reduce((sum, item) => sum + item.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  yield Buffer.concat(index);
  yield end;
}

function leaderboard(nickname, showAll) {
  const limit = 10;
  const rankings = db.prepare(`
    SELECT nickname, count(*) AS count FROM samples
    GROUP BY nickname COLLATE BINARY
    ORDER BY count DESC, nickname COLLATE BINARY LIMIT ?
  `).all(showAll ? -1 : limit + 1);
  const hasMore = rankings.length > limit;
  const leaders = showAll ? rankings : rankings.slice(0, limit);
  const total = db.prepare('SELECT count(*) AS count FROM samples').get().count;
  let personalCounts = null;
  let personalTotal = null;
  if (validNickname(nickname)) {
    personalCounts = Array(10).fill(0);
    const rows = db.prepare(`
      SELECT digit, count(*) AS count FROM samples
      WHERE nickname = ? COLLATE BINARY GROUP BY digit
    `).all(nickname);
    for (const { digit, count } of rows) personalCounts[digit] = count;
    personalTotal = personalCounts.reduce((sum, count) => sum + count, 0);
  }
  return { leaders, hasMore, total, personalTotal, personalCounts };
}

async function readPayload(req, res, limit = 4096) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      problem(res, 413, 'sampleTooLarge', 'Sample is too large.');
      return null;
    }
    chunks.push(chunk);
  }
  try {
    const payload = JSON.parse(Buffer.concat(chunks));
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload;
  } catch {}
  problem(res, 400, 'invalidSample', 'Invalid sample.');
  return null;
}

async function submit(req, res, showAll) {
  const sample = await readPayload(req, res);
  if (!sample) return;
  const { nickname, ownerToken, id, digit, hand, consentAccepted, source, pixels } = sample;
  if (!validNickname(nickname) || !['left', 'right'].includes(hand) || consentAccepted !== true) {
    return problem(res, 400, 'invalidContributor', 'Enter a nickname, choose your writing hand, and accept the dataset consent.');
  }
  if (typeof id !== 'string' || !/^[\da-f]{32}$/.test(id) ||
      !Number.isInteger(digit) || digit < 0 || digit > 9 ||
      !['canvas', 'paper'].includes(source) ||
      typeof pixels !== 'string' || !/^[A-Za-z0-9+/]{1046}==$/.test(pixels)) {
    return problem(res, 400, 'invalidDigit', 'Check the digit sample.');
  }
  const image = Buffer.from(pixels, 'base64');
  if (image.filter(pixel => pixel > 40).length < 8) {
    return problem(res, 400, 'faintDigit', 'The image is too faint. Try a thicker, darker line.');
  }
  if (ownerToken !== undefined && !validOwnerToken(ownerToken)) {
    return problem(res, 400, 'invalidContributor', 'Invalid contributor details.');
  }
  const ownerHash = ownerToken === undefined ? null : digest(ownerToken).toString('hex');
  const profile = ownerHash ? findProfile.get(ownerHash) : undefined;
  if (profile && profile.nickname !== nickname) {
    return problem(res, 409, 'nicknameChanged', 'Your nickname has changed. Refresh this page and try again.');
  }
  // An identical retry can recover from a dropped response without counting twice.
  const fingerprint = digest(image).toString('hex');
  const existing = db.prepare('SELECT id, digit, nickname, hand, consent_accepted, source, fingerprint, owner_hash FROM samples WHERE id = ? OR fingerprint = ?').all(id, fingerprint);
  if (existing.length) {
    const [previous] = existing;
    if (existing.length === 1 && previous.id === id &&
        previous.digit === digit && previous.nickname === nickname && previous.hand === hand &&
        previous.owner_hash === ownerHash &&
        previous.consent_accepted === 1 && previous.source === source &&
        previous.fingerprint === fingerprint) return json(res, 200, leaderboard(nickname, showAll));
    return problem(res, 409, 'duplicateDigit', 'This image was already contributed. Please write a fresh digit.');
  }
  if (ownerHash && !profile) {
    db.prepare('INSERT INTO contributor_profiles (owner_hash, nickname) VALUES (?, ?)').run(ownerHash, nickname);
  }
  insertSample.run(id, digit, nickname, hand, source, new Date().toISOString(), fingerprint, image, ownerHash);
  return json(res, 201, leaderboard(nickname, showAll));
}

async function renameContributor(req, res) {
  const payload = await readPayload(req, res);
  if (!payload) return;
  const { ownerToken, previousNickname, nickname } = payload;
  if (!validOwnerToken(ownerToken) || !validNickname(previousNickname) || !validNickname(nickname)) {
    return problem(res, 400, 'invalidContributor', 'Invalid contributor details.');
  }

  const ownerHash = digest(ownerToken).toString('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    const profile = findProfile.get(ownerHash);
    if (profile && profile.nickname !== previousNickname && profile.nickname !== nickname) {
      db.exec('ROLLBACK');
      return problem(res, 409, 'nicknameChanged', 'Your nickname has changed. Refresh this page and try again.');
    }
    db.prepare(`
      INSERT INTO contributor_profiles (owner_hash, nickname) VALUES (?, ?)
      ON CONFLICT(owner_hash) DO UPDATE SET nickname = excluded.nickname
    `).run(ownerHash, nickname);
    const { changes } = db.prepare('UPDATE samples SET nickname = ? WHERE owner_hash = ? AND nickname <> ?')
      .run(nickname, ownerHash, nickname);
    db.exec('COMMIT');
    return json(res, 200, { nickname, updated: changes });
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function exportClient(req) {
  const forwardedIp = req.headers['x-real-ip'];
  const ip = onRailway && typeof forwardedIp === 'string' && isIP(forwardedIp)
    ? forwardedIp
    : req.socket.remoteAddress || 'unknown';
  return createHmac('sha256', adminKey).update(ip).digest('hex');
}

function exportAttempt(client) {
  return db.prepare('SELECT failures, expires, lockouts FROM export_attempts WHERE client = ?').get(client);
}

function exportStatus(req, res) {
  if (!adminKey) return problem(res, 503, 'exportNotConfigured', 'Dataset export is unavailable because the administrator key is not configured.');
  const now = Date.now();
  const attempt = exportAttempt(exportClient(req));
  const retryAfter = attempt?.failures >= maxExportFailures
    ? Math.max(0, Math.ceil((attempt.expires - now) / 1000))
    : 0;
  return json(res, 200, { retryAfter });
}

function canExport(req, res) {
  if (!adminKey) {
    problem(res, 503, 'exportNotConfigured', 'Dataset export is unavailable because the administrator key is not configured.');
    return false;
  }
  const key = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!key) {
    problem(res, 401, 'invalidAdminKey', 'Check the administrator key.');
    return false;
  }
  const client = exportClient(req);
  const now = Date.now();
  const attempt = exportAttempt(client);
  const active = attempt && attempt.expires > now;
  if (active && attempt.failures >= maxExportFailures) {
    return exportCooldownResponse(res, attempt.expires - now);
  }
  if (sameKey(key)) {
    if (attempt) db.prepare('DELETE FROM export_attempts WHERE client = ?').run(client);
    return true;
  }

  const failures = (active ? attempt.failures : 0) + 1;
  const locked = failures >= maxExportFailures;
  const resetBefore = now - exportHistoryWindow;
  const previousLockouts = attempt && attempt.expires > resetBefore ? attempt.lockouts : 0;
  const lockouts = previousLockouts + Number(locked);
  const cooldown = Math.min(maxExportCooldown, exportAttemptWindow * 2 ** previousLockouts);
  const expires = locked ? now + cooldown : (active ? attempt.expires : now + exportAttemptWindow);
  db.prepare('DELETE FROM export_attempts WHERE expires <= ? AND (lockouts = 0 OR expires <= ?)').run(now, resetBefore);
  db.prepare(`
    INSERT INTO export_attempts (client, failures, expires, lockouts) VALUES (?, ?, ?, ?)
    ON CONFLICT(client) DO UPDATE SET failures = excluded.failures, expires = excluded.expires, lockouts = excluded.lockouts
  `).run(client, failures, expires, lockouts);
  if (locked) return exportCooldownResponse(res, expires - now);
  problem(res, 401, 'invalidAdminKey', 'Check the administrator key.');
  return false;
}

function exportCooldownResponse(res, remaining) {
  res.setHeader('Retry-After', Math.ceil(remaining / 1000));
  problem(res, 429, 'exportKeyCooldown', 'Too many incorrect attempts. Try again when the cooldown ends.');
  return false;
}

function datasetCounts(req, res) {
  if (!canExport(req, res)) return;
  const counts = Array(10).fill(0);
  for (const { digit, count } of db.prepare('SELECT digit, count(*) AS count FROM samples GROUP BY digit').all()) {
    counts[digit] = count;
  }
  return json(res, 200, { counts });
}

function nicknameFolders(req, res) {
  if (!canExport(req, res)) return;
  const folders = db.prepare(`
    SELECT nickname, count(*) AS count FROM samples
    GROUP BY nickname COLLATE BINARY ORDER BY nickname COLLATE BINARY
  `).all();
  return json(res, 200, { folders });
}

function sampleFilter(params) {
  const digit = params.get('digit');
  const nickname = params.get('nickname');
  if (nickname === null && digit !== null && /^[0-9]$/.test(digit)) {
    return { column: 'digit', value: Number(digit) };
  }
  if (digit === null && validNickname(nickname)) return { column: 'nickname', value: nickname };
  return null;
}

function folderSelection(filter, connection = db) {
  const ids = connection.prepare(`SELECT id FROM samples WHERE ${filter.column} = ? ORDER BY id`)
    .all(filter.value).map(({ id }) => id);
  return { ids, total: ids.length, selection: digest(ids.join('\n')).toString('hex') };
}

function samplePage(filter, page) {
  const limit = 24;
  const { total, selection } = folderSelection(filter);
  const pages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(page, pages);
  const rows = db.prepare(`
    SELECT id, digit, nickname, created, pixels FROM samples WHERE ${filter.column} = ?
    ORDER BY created DESC, id DESC LIMIT ? OFFSET ?
  `).all(filter.value, limit, (currentPage - 1) * limit);
  const samples = rows.map(({ id, digit, nickname, created, pixels }) => ({
    id, digit, nickname, created, image: png(pixels).toString('base64'),
  }));
  return { samples, total, selection, page: currentPage, pages };
}

function manageSamples(req, res, params, id) {
  if (!canExport(req, res)) return;
  const filter = sampleFilter(params);
  const page = Number(params.get('page') ?? 1);
  if (!filter || !Number.isSafeInteger(page) || page < 1) {
    return problem(res, 400, 'invalidSampleFolder', 'Choose a valid sample folder and page.');
  }
  if (req.method === 'GET') return json(res, 200, samplePage(filter, page));
  if (id !== undefined) {
    if (!/^[\da-f]{32}$/.test(id)) return problem(res, 400, 'invalidSample', 'Invalid sample ID.');
    const { changes } = db.prepare(`DELETE FROM samples WHERE id = ? AND ${filter.column} = ?`).run(id, filter.value);
    return json(res, 200, { ...samplePage(filter, page), removed: changes === 1 });
  }

  const selection = params.get('selection');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (selection !== folderSelection(filter).selection) {
      db.exec('ROLLBACK');
      return problem(res, 409, 'sampleFolderChanged', 'The folder changed. Reopen it and select the samples again.');
    }
    const { changes } = db.prepare(`DELETE FROM samples WHERE ${filter.column} = ?`).run(filter.value);
    db.exec('COMMIT');
    return json(res, 200, { ...samplePage(filter, 1), removedCount: changes });
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

async function exportDataset(req, res, params) {
  if (!canExport(req, res)) return;
  const filter = sampleFilter(params);
  const selection = params.get('selection');
  if (!filter && (params.has('digit') || params.has('nickname') || params.has('selection'))) {
    return problem(res, 400, 'invalidSampleFolder', 'Choose a valid sample folder.');
  }
  const snapshot = openExportSnapshot();
  try {
    if (filter && selection !== folderSelection(filter, snapshot).selection) {
      return problem(res, 409, 'sampleFolderChanged', 'The folder changed. Reopen it and select the samples again.');
    }
    const where = filter ? `WHERE ${filter.column} = ?` : '';
    const parameters = filter ? [filter.value] : [];
    return await sendDataset(res, snapshot, filter, where, parameters, req.method === 'POST' ? req : null);
  } finally {
    snapshot.close();
  }
}

function openExportSnapshot() {
  const connection = new DatabaseSync(databasePath, { readOnly: true });
  try {
    connection.exec('PRAGMA busy_timeout = 5000; BEGIN');
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

function resolveSelectedSamples(res, folder, { all, ids, selection }) {
  const chosen = new Set(ids);
  const matching = folder.ids.filter(id => chosen.has(id) !== all);
  if (folder.selection !== selection || matching.length !== (all ? folder.total - chosen.size : chosen.size)) {
    problem(res, 409, 'sampleFolderChanged', 'The folder changed. Reopen it and select the samples again.');
    return null;
  }
  if (matching.length === 0) {
    problem(res, 400, 'invalidSample', 'Select at least one sample.');
    return null;
  }
  return matching;
}

async function manageSelection(req, res, params) {
  if (!canExport(req, res)) return;
  const filter = sampleFilter(params);
  const page = Number(params.get('page') ?? 1);
  if (!filter || !Number.isSafeInteger(page) || page < 1) {
    return problem(res, 400, 'invalidSampleFolder', 'Choose a valid sample folder and page.');
  }
  const payload = await readPayload(req, res, 2_400_000);
  if (!payload) return;
  const { all, ids, selection } = payload;
  if (typeof all !== 'boolean' || !Array.isArray(ids) || ids.length > 65_535 ||
      ids.some(id => typeof id !== 'string' || !/^[\da-f]{32}$/.test(id)) ||
      typeof selection !== 'string') {
    return problem(res, 400, 'invalidSample', 'Invalid sample selection.');
  }

  const where = `WHERE ${filter.column} = ? AND id IN (SELECT value FROM json_each(?))`;
  if (req.method === 'POST') {
    const snapshot = openExportSnapshot();
    try {
      const matching = resolveSelectedSamples(res, folderSelection(filter, snapshot), payload);
      if (matching) return await sendDataset(res, snapshot, filter, where, [filter.value, JSON.stringify(matching)],
        params.get('download') === '1' ? req : null);
      return;
    } finally {
      snapshot.close();
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const matching = resolveSelectedSamples(res, folderSelection(filter), payload);
    if (!matching) {
      db.exec('ROLLBACK');
      return;
    }
    const { changes } = db.prepare(`DELETE FROM samples ${where}`).run(filter.value, JSON.stringify(matching));
    db.exec('COMMIT');
    return json(res, 200, { ...samplePage(filter, page), removedCount: changes });
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function* datasetFiles(rows, labels) {
  const manifest = [];
  for (const digit of labels) yield [`${digit}/`, Buffer.alloc(0)];
  for (const { id, digit, nickname, hand, consent_accepted, source, created, pixels } of rows) {
    const path = `${digit}/${id}.png`;
    yield [path, png(pixels)];
    const consentAccepted = consent_accepted === null ? null : consent_accepted === 1;
    manifest.push({ id, path, digit, nickname, hand, consentAccepted, source, created });
  }
  yield ['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2))];
}

async function sendDataset(res, snapshot, filter, where, parameters, ticketRequest = null) {
  const stats = snapshot.prepare(`SELECT digit, count(*) AS count FROM samples ${where} GROUP BY digit ORDER BY digit`)
    .all(...parameters);
  const count = stats.reduce((sum, row) => sum + row.count, 0);
  const labels = filter ? stats.map(row => row.digit) : Array.from({ length: 10 }, (_, digit) => digit);
  if (count + labels.length + 1 > 65_535) {
    return problem(res, 422, 'exportLimit', 'Dataset exceeds the ZIP export limit.');
  }
  if (ticketRequest) {
    const now = Date.now();
    for (const [token, ticket] of downloadTickets) {
      if (ticket.expires <= now) downloadTickets.delete(token);
    }
    const token = randomBytes(32).toString('hex');
    downloadTickets.set(token, {
      expires: now + downloadTicketLifetime,
      client: exportClient(ticketRequest),
      filter, where, parameters,
    });
    return json(res, 200, { download: `/api/export/download/${token}` });
  }
  const rows = snapshot.prepare(`
    SELECT id, digit, nickname, hand, consent_accepted, source, created, pixels FROM samples
    ${where} ORDER BY digit, created, id
  `).iterate(...parameters);
  const filename = filter?.column === 'digit' ? `digit-club-digit-${filter.value}.zip`
    : filter ? 'digit-club-nickname.zip' : 'digit-club-dataset.zip';
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.flushHeaders();
  try {
    await pipeline(Readable.from(zip(datasetFiles(rows, labels)), { objectMode: false }), res);
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
  }
}

async function redeemDownload(req, res, token) {
  const ticket = downloadTickets.get(token);
  if (!ticket || ticket.expires <= Date.now() || ticket.client !== exportClient(req)) {
    if (ticket?.expires <= Date.now()) downloadTickets.delete(token);
    return problem(res, 404, 'downloadLinkExpired', 'This download link expired. Prepare the ZIP again.');
  }
  downloadTickets.delete(token);
  const snapshot = openExportSnapshot();
  try {
    return await sendDataset(res, snapshot, ticket.filter, ticket.where, ticket.parameters);
  } finally {
    snapshot.close();
  }
}

createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && staticFiles.has(pathname)) {
      const [file, mime] = staticFiles.get(pathname);
      res.writeHead(200, { 'Content-Type': mime });
      return res.end(readFileSync(new URL(`./public/${file}`, import.meta.url)));
    }
    if (req.method === 'GET' && pathname === '/api/leaderboard') {
      return json(res, 200, leaderboard(searchParams.get('nickname'), searchParams.get('all') === '1'));
    }
    if (req.method === 'POST' && pathname === '/api/samples') return await submit(req, res, searchParams.get('all') === '1');
    if (req.method === 'POST' && pathname === '/api/contributor/rename') return await renameContributor(req, res);
    if (['GET', 'POST'].includes(req.method) && pathname === '/api/export') return await exportDataset(req, res, searchParams);
    if (req.method === 'GET' && pathname.startsWith('/api/export/download/')) {
      return await redeemDownload(req, res, pathname.slice('/api/export/download/'.length));
    }
    if (req.method === 'GET' && pathname === '/api/export/status') return exportStatus(req, res);
    if (req.method === 'GET' && pathname === '/api/export/counts') return datasetCounts(req, res);
    if (req.method === 'GET' && pathname === '/api/export/nicknames') return nicknameFolders(req, res);
    if (['POST', 'DELETE'].includes(req.method) && pathname === '/api/export/samples/selection') {
      return await manageSelection(req, res, searchParams);
    }
    if (['GET', 'DELETE'].includes(req.method) && pathname === '/api/export/samples') return manageSamples(req, res, searchParams);
    if (req.method === 'DELETE' && pathname.startsWith('/api/export/samples/')) {
      return manageSamples(req, res, searchParams, pathname.slice('/api/export/samples/'.length));
    }
    return problem(res, 404, 'notFound', 'Page not found.');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) problem(res, 500, 'requestFailed', 'Something went wrong. Please try again.');
    else res.destroy();
  }
}).listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
  console.log(`Digit Club running on http://localhost:${process.env.PORT || 3000}`);
});
