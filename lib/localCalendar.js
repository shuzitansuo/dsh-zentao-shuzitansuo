import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceFile = path.join(here, '..', 'tools', 'macos-calendar.swift');
const cacheDir = path.join(os.homedir(), '.dsh', 'zentao');
const binaryFile = path.join(cacheDir, 'macos-calendar');
const sourceMtimeFile = binaryFile + '.mtime';

const run = (cmd, args, timeout = 60000) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || error).trim()));
        return;
      }
      resolve(String(stdout || ''));
    });
  });

/** 首次使用时把 Swift 源码编译成 ~/.dsh/zentao/macos-calendar（有缓存，源码更新会重编）。 */
export async function ensureMacCalendarBinary() {
  await fsp.mkdir(cacheDir, { recursive: true });
  const stat = await fsp.stat(sourceFile);
  const stamp = String(stat.mtimeMs);
  let cached = '';
  try {
    cached = String(await fsp.readFile(sourceMtimeFile, 'utf8')).trim();
  } catch (error) {
    /* 首次编译 */
  }
  if (fs.existsSync(binaryFile) && cached === stamp) return binaryFile;
  try {
    await run('swiftc', ['-O', sourceFile, '-o', binaryFile], 180000);
  } catch (error) {
    throw new Error('编译本地日历组件失败（需要 Xcode 命令行工具）：' + error.message);
  }
  await fsp.writeFile(sourceMtimeFile, stamp, 'utf8');
  return binaryFile;
}

/** 列出本机日历（用于让用户勾选要同步哪几个）。 */
export async function listMacCalendars() {
  const binary = await ensureMacCalendarBinary();
  const stdout = await run(binary, ['--list'], 45000);
  const payload = JSON.parse(stdout.trim().split('\n').pop());
  if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || '读取日历列表失败');
  return Array.isArray(payload.calendars) ? payload.calendars : [];
}

/** 读取 macOS 系统日历事件：{ ok, days, count, events:[{uid,calendar,title,date,startTime,endTime,allDay,minutes,location}] } */
export async function readMacCalendar(options = {}) {
  const days = Math.max(1, Math.min(120, Number(options.days) || 14));
  const skip = String(options.skip == null ? '' : options.skip);
  const calendars = Array.isArray(options.calendars) ? options.calendars.filter(Boolean) : [];
  const args = ['--days', String(days)];
  // 明确勾选了日历就只按勾选来；没勾选时才用默认排除项
  args.push('--skip', calendars.length ? skip : skip || '中国大陆节假日,生日,Siri建议,健康');
  if (calendars.length) args.push('--calendar-ids', calendars.join(','));
  const binary = await ensureMacCalendarBinary();
  const stdout = await run(binary, args, 45000);
  let payload = null;
  try {
    payload = JSON.parse(stdout.trim().split('\n').pop());
  } catch (error) {
    throw new Error('本地日历返回内容无法解析');
  }
  if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || '读取本地日历失败');
  const events = Array.isArray(payload.events) ? payload.events : [];
  return { ok: true, days, count: events.length, events };
}
