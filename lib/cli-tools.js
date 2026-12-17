// Optional ZenTao CLI bridge for the custom chat panel.
//
// The installed ZenTao skill ships a Python CLI whose config already points at
// the same instance/account as the workbench. Exposing it as a tool gives the
// floating chat a second, independent way to query (and cautiously write)
// ZenTao data. The command is executed without a shell, with an allow-list for
// the first token, so model output cannot inject arbitrary commands.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ALLOWED_COMMANDS = new Set([
  'test',
  'products',
  'stories',
  'story',
  'newstory',
  'movestory',
  'delstory',
  'bugs',
  'bug',
  'newbug',
  'resolve',
  'closebug',
  'activate',
  'stats',
]);

function splitCommand(command) {
  const text = String(command || '');
  if (text.includes('\0')) throw new Error('命令包含非法字符');
  const tokens = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error('命令中的引号没有闭合');
  if (current) tokens.push(current);
  return tokens;
}

function clip(text, limit = 12000) {
  const value = String(text || '');
  return value.length > limit ? value.slice(0, limit) + '\n…(输出已截断)' : value;
}

function runFile(file, args, options) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }),
      },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }),
    );
  });
}

export function createZenTaoCliTool(options = {}) {
  const cliCandidates = [
    options.cliPath,
    process.env.ZENTAO_CLI_PATH,
    join(homedir(), '.workbuddy', 'skills', 'zentao', 'scripts', 'zt.py'),
  ].filter(Boolean);
  const cliPath = cliCandidates.find((candidate) => {
    try {
      return existsSync(candidate);
    } catch {
      return false;
    }
  });
  if (!cliPath) return null;

  const pythonCandidates = [
    options.pythonPath,
    process.env.ZENTAO_CLI_PYTHON,
    join(homedir(), '.workbuddy', 'binaries', 'python', 'versions', '3.13.12', 'bin', 'python3'),
  ].filter(Boolean);
  const pythonPath = pythonCandidates.find((candidate) => existsSync(candidate)) || 'python3';
  const timeoutMs = Number(options.timeoutMs) || 30000;

  return {
    name: 'zentao_cli',
    description:
      'Run the installed ZenTao command-line tool (zt.py) to query or operate ZenTao. ' +
      'Pass only the arguments after the script name, e.g. "products --json", "stories -p 5 --json", ' +
      '"bugs -p 5 --json", "stats", "newstory 标题 --product 5 --desc 描述", "newbug 标题 --product 5", ' +
      '"resolve 123 --resolution fixed --comment 说明", "closebug 123". ' +
      'The "config" command is not allowed. Prefer the native zentao_* tools when they fit; use this CLI for commands or fields those tools do not cover.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Arguments for zt.py, without the python executable or script path. Example: stories -p 5 --json',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (args = {}) => {
      let argv;
      try {
        argv = splitCommand(args.command);
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error), command: String(args.command || '') };
      }
      if (!argv.length) return { ok: false, error: '缺少 CLI 命令', command: '' };
      if (!ALLOWED_COMMANDS.has(argv[0])) {
        return {
          ok: false,
          error: '不支持的 CLI 命令：' + argv[0],
          command: String(args.command || ''),
        };
      }
      const { error, stdout, stderr } = await runFile(pythonPath, [cliPath, ...argv], { timeoutMs });
      const output = [stdout, stderr].filter(Boolean).join('\n').trim();
      if (error) {
        return {
          ok: false,
          error: error.message || String(error),
          command: String(args.command || ''),
          output: clip(output),
        };
      }
      return { ok: true, command: String(args.command || ''), output: clip(output) };
    },
  };
}
