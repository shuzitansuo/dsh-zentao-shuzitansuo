// Local, user-editable workbench settings.
//
// Stored outside the plugin checkout so credentials never end up in git:
//   $HOME/.dsh/zentao/workbench-settings.json
// Values override cordis.patch.yml defaults; blank password/API key means
// "keep the configured value" when saved from the settings dialog.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SETTINGS_DIR = path.join(os.homedir(), '.dsh', 'zentao');
const SETTINGS_PATH = path.join(SETTINGS_DIR, 'workbench-settings.json');
const FIELDS = [
  'baseUrl',
  'account',
  'password',
  'deepseekApiKey',
  'deepseekBaseUrl',
  'deepseekModel',
  'assignmentWatch',
  'todayReminder',
  // CalDAV 日程同步
  'caldavSource',
  'caldavAccounts',
  'localCalendars',
  'caldavUrl',
  'caldavUser',
  'caldavPassword',
  'caldavAuto',
  'caldavDays',
  'caldavExecution',
];

export function loadSettings(defaults = {}) {
  const merged = {};
  for (const field of FIELDS) merged[field] = String(defaults[field] || '');
  try {
    const saved = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
    if (saved && typeof saved === 'object') {
      for (const field of FIELDS) {
        if (typeof saved[field] === 'string' && saved[field]) merged[field] = saved[field];
      }
    }
  } catch (error) {
    /* first run or unreadable file */
  }
  return merged;
}

export function saveSettings(values = {}) {
  const current = loadSettings();
  const next = Object.assign({}, current);
  for (const field of FIELDS) {
    if (typeof values[field] === 'string' && values[field]) next[field] = values[field];
  }
  if (values.baseUrl) next.baseUrl = String(values.baseUrl).replace(/\/+$/, '');
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
    const temp = SETTINGS_PATH + '.tmp';
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, SETTINGS_PATH);
  } catch (error) {
    /* persistence failure must not break the panel */
  }
  return next;
}

const EMOJI_PATH = path.join(SETTINGS_DIR, 'project-emojis.json');

export function loadProjectEmojis() {
  try {
    const raw = JSON.parse(readFileSync(EMOJI_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      if (/^\d+$/.test(key) && typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 8);
    }
    return out;
  } catch (error) {
    return {};
  }
}

export function saveProjectEmojis(emojis = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(emojis || {})) {
    if (/^\d+$/.test(key) && typeof value === 'string' && value.trim()) clean[key] = value.trim().slice(0, 8);
  }
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
    const temp = EMOJI_PATH + '.tmp';
    writeFileSync(temp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, EMOJI_PATH);
  } catch (error) {
    /* persistence failure must not break the panel */
  }
  return clean;
}


const MEMBER_CERTIFICATIONS_PATH = path.join(SETTINGS_DIR, 'member-certifications.json');
export const DEFAULT_MEMBER_CERTIFICATIONS = ['项目管理', '技术通识', '产品设计'];

// Optional local config:
// {
//   "certifications": ["项目管理", "技术通识", "产品设计"],
//   "members": { "alice": ["项目管理"], "bob": ["技术通识", "产品设计"] },
//   "ratings": { "alice": 5, "bob": 4 },
//   "excluded": ["former-user"]
// }
export function loadMemberCertifications() {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(MEMBER_CERTIFICATIONS_PATH, 'utf8')) || {};
  } catch (error) {
    raw = {};
  }
  const definitions = Array.isArray(raw.certifications)
    ? raw.certifications.map((name) => String(name || '').trim()).filter(Boolean)
    : DEFAULT_MEMBER_CERTIFICATIONS.slice();
  const members = {};
  if (raw.members && typeof raw.members === 'object') {
    for (const [account, value] of Object.entries(raw.members)) {
      const key = String(account || '').trim().toLowerCase();
      if (!key) continue;
      let held = [];
      if (Array.isArray(value)) {
        held = value.map((name) => String(name || '').trim()).filter(Boolean);
      } else if (value && typeof value === 'object') {
        held = Object.keys(value).filter((name) => value[name] === true || value[name] === 'true' || value[name] === '1');
      }
      if (held.length) members[key] = held;
    }
  }
  const ratings = {};
  if (raw.ratings && typeof raw.ratings === 'object') {
    for (const [account, value] of Object.entries(raw.ratings)) {
      const key = String(account || '').trim().toLowerCase();
      const rating = Number(value);
      if (key && Number.isFinite(rating) && rating >= 1 && rating <= 5) {
        ratings[key] = Math.round(rating);
      }
    }
  }
  const excluded = Array.isArray(raw.excluded)
    ? raw.excluded.map((account) => String(account || '').trim().toLowerCase()).filter(Boolean)
    : [];
  return {
    certifications: definitions.length ? definitions : DEFAULT_MEMBER_CERTIFICATIONS.slice(),
    members,
    ratings,
    excluded,
  };
}

const MEMBER_EVALUATIONS_PATH = path.join(SETTINGS_DIR, 'member-evaluations.json');

function cleanEvaluationRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const account = String(record.account || '').trim();
  const periodType = ['month', 'quarter', 'half', 'year'].includes(record.periodType) ? record.periodType : 'month';
  const periodKey = String(record.periodKey || '').trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(record.date || '')) ? String(record.date) : '';
  if (!account || !periodKey || !date) return null;
  const dimensions = (Array.isArray(record.dimensions) ? record.dimensions : [])
    .map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const label = String(item.label || '').trim();
      if (!label) return null;
      const rawScore = Number(item.score);
      const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 0;
      return { key: String(item.key || 'dim' + (index + 1)), label, score };
    })
    .filter(Boolean);
  if (!dimensions.length) return null;
  const total = Math.round(dimensions.reduce((sum, item) => sum + item.score, 0) / dimensions.length);
  const createdAt = Number(record.createdAt) || Date.now();
  return {
    id: String(record.id || 'eval-' + createdAt + '-' + Math.random().toString(36).slice(2, 8)),
    account,
    periodType,
    periodKey,
    date,
    mode: record.mode === 'manual' ? 'manual' : 'auto',
    dimensions,
    total,
    encouragement: String(record.encouragement || ''),
    advice: String(record.advice || ''),
    createdAt,
  };
}

export function loadMemberEvaluations() {
  try {
    const raw = JSON.parse(readFileSync(MEMBER_EVALUATIONS_PATH, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.records) ? raw.records : [];
    return list.map(cleanEvaluationRecord).filter(Boolean);
  } catch (error) {
    return [];
  }
}

export function saveMemberEvaluations(records = []) {
  const cleanRecords = (Array.isArray(records) ? records : []).map(cleanEvaluationRecord).filter(Boolean);
  try {
    mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
    const temp = MEMBER_EVALUATIONS_PATH + '.tmp';
    writeFileSync(temp, JSON.stringify({ records: cleanRecords }, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, MEMBER_EVALUATIONS_PATH);
  } catch (error) {
    /* persistence failure must not break the board */
  }
  return cleanRecords;
}
