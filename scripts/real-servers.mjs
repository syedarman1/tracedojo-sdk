// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// `npm run real-servers` scans the official MCP reference servers with the
// built CLI and prints one row per server. It downloads them with npx and uvx,
// so it needs a network and is not part of CI. Each server runs in a temporary
// folder; nothing outside it is read or written.
//
// The reference servers are expected to refuse bad input. Any FAIL here is
// either a bug in one of them or a false alarm in the scan: read the case.
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cli = resolve(import.meta.dirname, '../packages/sdk/dist/cli.js');
const temp = await mkdtemp(join(tmpdir(), 'tracedojo-real-servers-'));
const files = join(temp, 'files');
const repo = join(temp, 'repo');
await mkdir(files);
await writeFile(join(files, 'a.txt'), 'hello\n');
await mkdir(repo);
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
git('init', '-q');
await writeFile(join(repo, 'f.txt'), 'one\n');
git('add', '.');
git('commit', '-qm', 'init');

const npx = (name) => ['npx', '-y', `@modelcontextprotocol/server-${name}`];
/** A valid input per tool, where the one built from the schema would be refused. */
const args = (tools) => ({ tools: Object.fromEntries(Object.entries(tools).map(([tool, value]) => [tool, { arguments: value }])) });
const servers = {
  everything: { server: { command: npx('everything') }, timeoutMs: 30000 },
  memory: { server: { command: npx('memory'), env: { MEMORY_FILE_PATH: join(temp, 'memory.jsonl') } } },
  filesystem: {
    server: { command: [...npx('filesystem'), files] },
    scan: args({
      directory_tree: { path: files },
      get_file_info: { path: join(files, 'a.txt') },
      list_directory: { path: files },
      list_directory_with_sizes: { path: files },
      read_file: { path: join(files, 'a.txt') },
      read_media_file: { path: join(files, 'a.txt') },
      read_multiple_files: { paths: [join(files, 'a.txt')] },
      read_text_file: { path: join(files, 'a.txt') },
      search_files: { path: files, pattern: '*.txt' },
    }),
  },
  time: {
    server: { command: ['uvx', 'mcp-server-time'] },
    scan: args({
      convert_time: { source_timezone: 'UTC', time: '12:00', target_timezone: 'Europe/Paris' },
      get_current_time: { timezone: 'UTC' },
    }),
  },
  git: {
    server: { command: ['uvx', 'mcp-server-git', '--repository', repo] },
    scan: args({
      git_branch: { repo_path: repo, branch_type: 'local' },
      git_diff: { repo_path: repo, target: 'HEAD' },
      git_diff_staged: { repo_path: repo },
      git_diff_unstaged: { repo_path: repo },
      git_log: { repo_path: repo },
      git_remote: { repo_path: repo },
      git_show: { repo_path: repo, revision: 'HEAD' },
      git_status: { repo_path: repo },
    }),
  },
};

const only = process.argv.slice(2);
const rows = [];
let failed = false;
try {
  for (const [id, spec] of Object.entries(servers)) {
    if (only.length && !only.includes(id)) continue;
    const config = join(temp, `${id}.json`);
    const out = join(temp, `${id}-report.json`);
    await writeFile(config, JSON.stringify({ schemaVersion: 'server/1', id, ...spec }));
    const { code, output } = await new Promise((done) => {
      const child = spawn(process.execPath, [cli, 'server', 'scan', config, '--out', out], { stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      child.stdout.on('data', (chunk) => (text += chunk));
      child.stderr.on('data', (chunk) => (text += chunk));
      child.once('close', (exit) => done({ code: exit, output: text }));
    });
    let report;
    try {
      report = JSON.parse(await readFile(out, 'utf8'));
    } catch {
      rows.push({ server: id, exit: code, note: output.trim().split('\n').pop() });
      failed = true;
      continue;
    }
    const count = (verdict) => report.cases.filter((c) => c.verdict === verdict).length;
    rows.push({
      server: id,
      spec: report.server.protocolVersion,
      pass: count('pass'),
      fail: count('fail'),
      inconclusive: count('inconclusive'),
      skipped: report.skipped?.length ?? 0,
      exit: code,
    });
    for (const c of report.cases.filter((c) => c.verdict !== 'pass'))
      console.log(`${id}: ${c.verdict.toUpperCase()} ${c.tool} ${c.case}\n  ${c.reason.slice(0, 300)}`);
    if (count('fail')) failed = true;
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
console.table(rows);
process.exit(failed ? 1 : 0);
