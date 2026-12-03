/**
 * 把禅道任务转成 iCalendar（.ics）订阅源。
 *
 * 只做「只读订阅」：每条任务是一个全天事件（挂在截止日期那天），
 * 名称、状态、所属迭代、链接都写进事件里，方便在系统日历里一眼看到。
 */

const pad = (value) => String(value).padStart(2, '0');

/** 本地日期（YYYY-MM-DD）→ iCal 的 DATE 值（YYYYMMDD）。 */
const icsDate = (day) => {
  const text = String(day || '').slice(0, 10);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  return match[1] + match[2] + match[3];
};

/** 截止日 +1 天，作为 DTEND（iCal 的全天事件结束日期是开区间）。 */
const nextDay = (day) => {
  const match = String(day || '')
    .slice(0, 10)
    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
};

const nowStamp = () => {
  const date = new Date();
  return (
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
};

/** iCal 文本转义：反斜杠、分号、逗号、换行。 */
const escapeText = (value) =>
  String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');

/** 按 RFC 5545 折行：每行不超过 75 个字节，续行以空格开头。 */
const foldLine = (line) => {
  const text = String(line);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= 75) return text;
  const out = [];
  let current = '';
  let currentBytes = 0;
  let limit = 75;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (currentBytes + size > limit) {
      out.push(current);
      current = '';
      currentBytes = 0;
      limit = 74; // 续行前面要加一个空格
    }
    current += char;
    currentBytes += size;
  }
  if (current) out.push(current);
  return out.join('\r\n ');
};

const eventOf = (task, baseUrl) => {
  const day = String(task.deadline || '').slice(0, 10);
  const start = icsDate(day);
  if (!start) return null;
  const end = icsDate(nextDay(day)) || start;
  const done = task.done === true || task.status === 'done' || task.status === 'closed';
  const summary = (done ? '✅ ' : '') + (task.title || '未命名任务');
  const parts = [];
  if (task.executionName) parts.push('迭代：' + task.executionName);
  if (task.statusText) parts.push('状态：' + task.statusText);
  if (task.assignedDate) parts.push('指派日期：' + task.assignedDate);
  const url = baseUrl ? String(baseUrl).replace(/\/+$/, '') + (task.url || '') : '';
  if (url) parts.push('禅道：' + url);
  const lines = [
    'BEGIN:VEVENT',
    'UID:zentao-task-' + task.id + '@dsh-zentao',
    'DTSTAMP:' + nowStamp(),
    'DTSTART;VALUE=DATE:' + start,
    'DTEND;VALUE=DATE:' + end,
    'SUMMARY:' + escapeText(summary),
    'STATUS:' + (done ? 'COMPLETED' : 'CONFIRMED'),
    'TRANSP:TRANSPARENT',
    'CATEGORIES:' + escapeText(task.statusText || '任务'),
    'DESCRIPTION:' + escapeText(parts.join('\n')),
  ];
  if (url) lines.push('URL:' + url);
  lines.push('END:VEVENT');
  return lines.map(foldLine).join('\r\n');
};

/**
 * @param {Array} tasks  myTasks() 的行（有 deadline 的才会出现在日历里）
 * @param {{baseUrl?: string, name?: string}} options
 */
export function buildCalendarFeed(tasks, options = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const events = list.map((task) => eventOf(task, options.baseUrl)).filter(Boolean);
  const head = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//DSH//ZenTao Workbench//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:' + escapeText(options.name || '禅道任务'),
    'X-WR-TIMEZONE:' + escapeText(options.timezone || 'Asia/Shanghai'),
    'REFRESH-INTERVAL;VALUE=DURATION:PT30M',
    'X-PUBLISHED-TTL:PT30M',
  ];
  return [...head, ...events, 'END:VCALENDAR'].join('\r\n') + '\r\n';
}
