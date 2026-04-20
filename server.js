#!/usr/bin/env node
/**
 * Profile API — Node.js built-ins only (no npm packages needed).
 * Storage: JSON file (profiles.json) acting as a simple persistent store.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'profiles.json');

// ─── Persistent Store ──────────────────────────────────────────────────────

function loadDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function saveDB(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf8');
}

// ─── UUID v7 ───────────────────────────────────────────────────────────────

function uuidv7() {
  const now = BigInt(Date.now());
  const tsHex = now.toString(16).padStart(12, '0');
  const rand = crypto.randomBytes(10);
  rand[0] = (rand[0] & 0x0f) | 0x70;
  rand[2] = (rand[2] & 0x3f) | 0x80;
  const rh = rand.toString('hex');
  return [
    tsHex.slice(0, 8),
    tsHex.slice(8, 12),
    '7' + rh.slice(0, 3),
    rh.slice(3, 7),
    rh.slice(7, 19),
  ].join('-');
}

// ─── External API Fetcher ──────────────────────────────────────────────────

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('Timeout')));
  });
}

async function fetchGenderize(name) {
  const data = await fetchJSON(`https://api.genderize.io?name=${encodeURIComponent(name)}`);
  if (!data.gender || !data.count) throw { statusCode: 502, api: 'Genderize' };
  return { gender: data.gender, gender_probability: data.probability, sample_size: data.count };
}

async function fetchAgify(name) {
  const data = await fetchJSON(`https://api.agify.io?name=${encodeURIComponent(name)}`);
  if (data.age === null || data.age === undefined) throw { statusCode: 502, api: 'Agify' };
  return { age: data.age };
}

async function fetchNationalize(name) {
  const data = await fetchJSON(`https://api.nationalize.io?name=${encodeURIComponent(name)}`);
  if (!data.country || !data.country.length) throw { statusCode: 502, api: 'Nationalize' };
  const top = data.country.reduce((a, b) => (a.probability >= b.probability ? a : b));
  return { country_id: top.country_id, country_probability: top.probability };
}

function classifyAge(age) {
  if (age <= 12) return 'child';
  if (age <= 19) return 'teenager';
  if (age <= 59) return 'adult';
  return 'senior';
}

async function buildProfile(name) {
  const [g, a, n] = await Promise.all([fetchGenderize(name), fetchAgify(name), fetchNationalize(name)]);
  return { ...g, ...a, age_group: classifyAge(a.age), ...n };
}

// ─── HTTP Helpers ──────────────────────────────────────────────────────────

function sendJSON(res, statusCode, body) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { resolve(null); } });
    req.on('error', reject);
  });
}

// ─── Formatters ────────────────────────────────────────────────────────────

function formatProfile(p) {
  return {
    id: p.id, name: p.name, gender: p.gender,
    gender_probability: p.gender_probability, sample_size: p.sample_size,
    age: p.age, age_group: p.age_group,
    country_id: p.country_id, country_probability: p.country_probability,
    created_at: p.created_at,
  };
}

function formatProfileList(p) {
  return { id: p.id, name: p.name, gender: p.gender, age: p.age, age_group: p.age_group, country_id: p.country_id };
}

// ─── Handlers ──────────────────────────────────────────────────────────────

async function handleCreate(req, res) {
  const body = await readBody(req);
  if (body === null) return sendJSON(res, 400, { status: 'error', message: 'Invalid JSON body' });

  const { name } = body;
  if (name === undefined || name === null || name === '')
    return sendJSON(res, 400, { status: 'error', message: 'Missing or empty name' });
  if (typeof name !== 'string')
    return sendJSON(res, 422, { status: 'error', message: 'Invalid type' });

  const trimmed = name.trim();
  if (!trimmed)
    return sendJSON(res, 400, { status: 'error', message: 'Missing or empty name' });

  const db = loadDB();
  const existing = Object.values(db).find(p => p.name.toLowerCase() === trimmed.toLowerCase());
  if (existing)
    return sendJSON(res, 200, { status: 'success', message: 'Profile already exists', data: formatProfile(existing) });

  let profileData;
  try {
    profileData = await buildProfile(trimmed);
  } catch (err) {
    if (err.statusCode === 502)
      return sendJSON(res, 502, { status: 'error', message: `${err.api} returned an invalid response` });
    console.error('External API error:', err);
    return sendJSON(res, 502, { status: 'error', message: 'Upstream API failure' });
  }

  const id = uuidv7();
  const profile = { id, name: trimmed, ...profileData, created_at: new Date().toISOString() };
  db[id] = profile;
  saveDB(db);
  return sendJSON(res, 201, { status: 'success', data: formatProfile(profile) });
}

function handleGetAll(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const fGender = url.searchParams.get('gender');
  const fCountry = url.searchParams.get('country_id');
  const fAgeGroup = url.searchParams.get('age_group');

  let profiles = Object.values(loadDB());
  if (fGender) profiles = profiles.filter(p => p.gender && p.gender.toLowerCase() === fGender.toLowerCase());
  if (fCountry) profiles = profiles.filter(p => p.country_id && p.country_id.toLowerCase() === fCountry.toLowerCase());
  if (fAgeGroup) profiles = profiles.filter(p => p.age_group && p.age_group.toLowerCase() === fAgeGroup.toLowerCase());

  return sendJSON(res, 200, { status: 'success', count: profiles.length, data: profiles.map(formatProfileList) });
}

function handleGetOne(req, res, id) {
  const profile = loadDB()[id];
  if (!profile) return sendJSON(res, 404, { status: 'error', message: 'Profile not found' });
  return sendJSON(res, 200, { status: 'success', data: formatProfile(profile) });
}

function handleDelete(req, res, id) {
  const db = loadDB();
  if (!db[id]) return sendJSON(res, 404, { status: 'error', message: 'Profile not found' });
  delete db[id];
  saveDB(db);
  res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
  res.end();
}

// ─── Server ────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const pathname = new URL(req.url, `http://localhost:${PORT}`).pathname.replace(/\/$/, '');
  const base = '/api/profiles';
  const isBase = pathname === base;
  const withId = pathname.startsWith(base + '/') ? pathname.slice(base.length + 1) : null;

  try {
    if (isBase && req.method === 'POST')   return await handleCreate(req, res);
    if (isBase && req.method === 'GET')    return handleGetAll(req, res);
    if (withId && req.method === 'GET')    return handleGetOne(req, res, withId);
    if (withId && req.method === 'DELETE') return handleDelete(req, res, withId);
    return sendJSON(res, 404, { status: 'error', message: 'Route not found' });
  } catch (err) {
    console.error('Unhandled error:', err);
    return sendJSON(res, 500, { status: 'error', message: 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Profile API running on http://localhost:${PORT}`);
});