/**
 * 通用 CalDAV 日历读取（iCalendar 解析 + SabreDAV 发现）。
 *
 * 只做插件需要的最小集合：发现日历、按时间范围拉 VEVENT、把事件整理成
 * 「本地日期 + 标题 + 起止时间」的结构，交给上层写成禅道任务。
 */

const XML_HEADERS = {
  'content-type': 'application/xml; charset=utf-8',
  depth: '0',
};

const PROPFIND_PRINCIPAL = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`;

const PROPFIND_HOME = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`;

const PROPFIND_CALENDARS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>`;

const calendarQuery = (startStamp, endStamp) => `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${startStamp}" end="${endStamp}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;

const pad = (value) => String(value).padStart(2, '0');
const dateKeyOf = (date) => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
const stampOf = (date) =>
  date.getUTCFullYear() +
  pad(date.getUTCMonth() + 1) +
  pad(date.getUTCDate()) +
  'T' +
  pad(date.getUTCHours()) +
  pad(date.getUTCMinutes()) +
  pad(date.getUTCSeconds()) +
  'Z';

const decodeXml = (value) =>
  String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** 展开 ICS 的折行（续行以空格或 tab 开头）。 */
const unfold = (text) => String(text || '').replace(/\r?\n[ \t]/g, '');

/** 解析一条属性：NAME;PARAM=1:VALUE */
const parseProperty = (line) => {
  const index = line.indexOf(':');
  if (index < 0) return null;
  const head = line.slice(0, index);
  const value = line.slice(index + 1);
  const [name, ...rawParams] = head.split(';');
  const params = {};
  for (const raw of rawParams) {
    const eq = raw.indexOf('=');
    if (eq < 0) continue;
    params[raw.slice(0, eq).toUpperCase()] = raw.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: String(name || '').toUpperCase(), params, value };
};

/** 把 DTSTART/DTEND 解析成本地时间。allDay=true 时只有日期。 */
const parseDateValue = (prop) => {
  if (!prop) return null;
  const raw = String(prop.value || '').trim();
  const isDateOnly = String(prop.params.VALUE || '').toUpperCase() === 'DATE' || /^\d{8}$/.test(raw);
  if (isDateOnly && /^\d{8}$/.test(raw)) {
    const year = Number(raw.slice(0, 4));
    const month = Number(raw.slice(4, 6)) - 1;
    const day = Number(raw.slice(6, 8));
    const date = new Date(year, month, day);
    return { date, allDay: true };
  }
  const match = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, utc] = match;
  const date = utc
    ? new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
    : new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  return { date, allDay: false };
};

/** 解析一段 VCALENDAR 里所有 VEVENT（不展开 RRULE 的例外项）。 */
const parseEvents = (icsText) => {
  const text = unfold(icsText);
  const lines = text.split(/\r?\n/);
  const events = [];
  let current = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:VEVENT')) {
      current = { raw: [] };
      continue;
    }
    if (upper.startsWith('END:VEVENT')) {
      if (current) events.push(current);
      current = null;
      continue;
    }
    if (!current) continue;
    current.raw.push(line);
    const prop = parseProperty(line);
    if (!prop) continue;
    if (prop.name === 'UID') current.uid = prop.value.trim();
    else if (prop.name === 'SUMMARY') current.summary = decodeXml(prop.value).replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/gi, ' ').trim();
    else if (prop.name === 'DESCRIPTION') current.description = decodeXml(prop.value).replace(/\\n/gi, ' ').trim();
    else if (prop.name === 'DTSTART') current.start = parseDateValue(prop);
    else if (prop.name === 'DTEND') current.end = parseDateValue(prop);
    else if (prop.name === 'RRULE') current.rrule = prop.value.trim();
    else if (prop.name === 'STATUS') current.status = prop.value.trim();
  }
  return events;
};

/** 简单展开 DAILY / WEEKLY（带 COUNT/UNTIL），最多 60 次。 */
const expandEvents = (event, from, to) => {
  const out = [];
  const base = event.start && event.start.date;
  if (!base) return out;
  if (!event.rrule) {
    out.push(event);
    return out;
  }
  const rule = {};
  for (const part of event.rrule.split(';')) {
    const [key, value] = part.split('=');
    if (key) rule[key.toUpperCase()] = value || '';
  }
  const freq = String(rule.FREQ || '').toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return out;
  const stepDays = freq === 'DAILY' ? 1 : 7;
  const count = Number(rule.COUNT) || 60;
  let until = null;
  if (rule.UNTIL) {
    const parsed = rule.UNTIL.replace(/Z$/, '').match(/^(\d{4})(\d{2})(\d{2})/);
    if (parsed) until = new Date(Number(parsed[1]), Number(parsed[2]) - 1, Number(parsed[3]));
  }
  const durationMs = event.end && event.start ? event.end.date.getTime() - event.start.date.getTime() : 0;
  for (let i = 0; i < Math.min(count, 60); i += 1) {
    const start = new Date(base.getTime());
    start.setDate(start.getDate() + i * stepDays);
    if (until && start > until) break;
    if (start > to) break;
    const end = new Date(start.getTime() + durationMs);
    if (end < from) continue;
    out.push(Object.assign({}, event, { start: { date: start, allDay: event.start.allDay }, end: { date: end, allDay: event.start.allDay } }));
  }
  return out;
};

const calendarPathOf = (value) => {
  const text = String(value || '').trim();
  if (!text) throw new Error('日历地址为空');
  const url = new URL(text);
  if (!/^https?:$/.test(url.protocol)) throw new Error('CalDAV 地址必须是 http/https');
  return url;
};

/**
 * 创建一个 CalDAV 客户端。
 * @param {{serverUrl: string, username: string, password: string}} options
 */
/** 解析 ICS 文本（导出给测试与其它模块用）。 */
export const parseIcsEvents = (icsText) => parseEvents(icsText);

export function createCalDavClient(options) {
  const serverUrl = String(options.serverUrl || '').trim().replace(/\/+$/, '');
  const username = String(options.username || '').trim();
  const password = String(options.password || '');
  if (!serverUrl) throw new Error('请填写 CalDAV 服务器地址');
  if (!username || !password) throw new Error('请填写 CalDAV 用户名和密码');
  const base = calendarPathOf(serverUrl);
  const auth = 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64');

  const request = async (url, init = {}) => {
    // 注意先合并 init 再覆盖 headers，否则 init.headers 会把 authorization 冲掉
    const headers = Object.assign({ authorization: auth }, init.headers || {});
    const response = await fetch(url, Object.assign({}, init, { headers }));
    const body = await response.text();
    if (response.status === 401) throw new Error('CalDAV 认证失败（用户名或密码不对）');
    if (!response.ok && response.status !== 207) throw new Error('CalDAV 请求失败：HTTP ' + response.status);
    return body;
  };

  const propfind = async (path, body, depth = '0') =>
    request(new URL(path, base).toString(), {
      method: 'PROPFIND',
      headers: Object.assign({}, XML_HEADERS, { depth }),
      body,
    });

  /** 找到日历集合的路径（优先 default）。 */
  const discoverCalendar = async () => {
    const rootXml = await propfind(base.pathname, PROPFIND_PRINCIPAL);
    const principal = decodeXml(
      (rootXml.match(/<(?:(\w+):)?current-user-principal>[\s\S]*?<(?:(?:\w+):)?href>([^<]+)<\/(?:(?:\w+):)?href>/) || [])[2] || '',
    );
    const principalPath = principal || base.pathname;
    const homeXml = await propfind(principalPath, PROPFIND_HOME);
    const home = decodeXml(
      (homeXml.match(/<(?:(\w+):)?calendar-home-set>[\s\S]*?<(?:(?:\w+):)?href>([^<]+)<\/(?:(?:\w+):)?href>/) || [])[2] || '',
    );
    if (!home) throw new Error('CalDAV 没有返回日历目录');
    const listXml = await propfind(home, PROPFIND_CALENDARS, '1');
    const blocks = listXml.split('<d:response>').slice(1);
    const calendars = [];
    for (const block of blocks) {
      if (!/<(?:(?:\w+):)?resourcetype>[\s\S]*?<(?:(?:\w+):)?calendar\s*\/?>/.test(block)) continue;
      const href = decodeXml((block.match(/<(?:(?:\w+):)?href>([^<]+)<\/(?:(?:\w+):)?href>/) || [])[1] || '');
      const name = decodeXml((block.match(/<(?:(?:\w+):)?displayname>([^<]*)<\/(?:(?:\w+):)?displayname>/) || [])[1] || '');
      if (!href || /\/inbox\/|\/outbox\//.test(href)) continue;
      calendars.push({ href, name });
    }
    if (!calendars.length) throw new Error('CalDAV 里没有找到日历');
    const picked = calendars.find((item) => /default/i.test(item.href)) || calendars[0];
    return picked;
  };

  /**
   * 拉取时间范围内的事件。
   * @returns {Promise<{calendar: {href:string,name:string}, events: Array}>}
   */
  const fetchEvents = async ({ from, to }) => {
    const calendar = await discoverCalendar();
    const xml = await request(new URL(calendar.href, base).toString(), {
      method: 'REPORT',
      headers: Object.assign({}, XML_HEADERS, { depth: '1' }),
      body: calendarQuery(stampOf(from), stampOf(to)),
    });
    const events = [];
    for (const block of xml.split('<d:response>').slice(1)) {
      const dataMatch = block.match(/<(?:(?:\w+):)?calendar-data>([\s\S]*?)<\/(?:(?:\w+):)?calendar-data>/);
      if (!dataMatch) continue;
      const parsed = parseEvents(decodeXml(dataMatch[1]));
      for (const event of parsed) {
        for (const instance of expandEvents(event, from, to)) {
          const start = instance.start && instance.start.date;
          if (!start) continue;
          if (start < from || start > to) continue;
          const end = instance.end && instance.end.date;
          const minutes = end ? Math.max(0, (end.getTime() - start.getTime()) / 60000) : 0;
          events.push({
            uid: instance.uid || '',
            title: (instance.summary || '').trim(),
            description: (instance.description || '').trim(),
            dateKey: dateKeyOf(start),
            startTime: instance.start.allDay ? '' : pad(start.getHours()) + ':' + pad(start.getMinutes()),
            endTime: instance.end && !instance.start.allDay && end ? pad(end.getHours()) + ':' + pad(end.getMinutes()) : '',
            allDay: Boolean(instance.start.allDay),
            minutes,
          });
        }
      }
    }
    return { calendar, events };
  };

  return { discoverCalendar, fetchEvents, serverUrl, username };
}
