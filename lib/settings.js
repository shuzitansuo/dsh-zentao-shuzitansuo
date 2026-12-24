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
