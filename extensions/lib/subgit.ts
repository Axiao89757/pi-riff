import { execFile } from 'node:child_process';
import { readdir, lstat, mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getAgentDir, getSettingsListTheme } from '@earendil-works/pi-coding-agent';
import { SettingsList, Text, Container, visibleWidth, type SettingItem } from '@earendil-works/pi-tui';

const exec = promisify(execFile);
const key = 'riff-subgit';
const unknown = { dirty: '?', files: '?', ahead: '?', behind: '?' };

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, '�');

async function inspect(root: string, name: string) {
  const cwd = join(root, name);
  try { await lstat(join(cwd, '.git')); } catch { return; }
  const git = async (...args: string[]) => (await exec('git', ['--no-optional-locks', ...args], {
    cwd, timeout: 4000, maxBuffer: 16 * 1024 * 1024,
  })).stdout;
  try {
    const records = (await git('status', '--porcelain=v2', '--branch', '--ahead-behind', '-z', '-uall')).split('\0');
    let branch = '—', oid = '', dirty = 0, { files, ahead, behind } = unknown;
    for (let i = 0; i < records.length; i++) {
      const row = records[i];
      if (row.startsWith('# branch.head ')) branch = row.slice(14);
      else if (row.startsWith('# branch.oid ')) oid = row.slice(13);
      else if (row.startsWith('# branch.ab ')) {
        const ab = /^# branch\.ab \+(\d+) -(\d+)$/.exec(row);
        ahead = ab?.[1] ?? '?'; behind = ab?.[2] ?? '?';
      } else if (/^[12u?] /.test(row)) {
        dirty++;
        if (row.startsWith('2 ')) i++;
      }
    }
    if (branch === '(detached)') branch = `detached@${oid.slice(0, 8)}`;
    if (ahead === '0') files = '0';
    else if (ahead !== '?') {
      try {
        const names = await git('log', '--format=', '--name-only', '-z', '--diff-merges=remerge', '@{upstream}..HEAD');
        files = String(new Set(names.split('\0').filter(Boolean)).size);
      } catch { /* Keep the other counts when history is unavailable. */ }
    }
    return { name, branch: clean(branch), dirty: String(dirty), files, ahead, behind };
  } catch { return { name, branch: '—', ...unknown }; }
}

export function registerSubgit(pi: ExtensionAPI) {
  let enabled = true, stop = (_keepWidget = false) => {}, refresh: (() => Promise<void>) | undefined;
  const hidden = new Set<string>();
  const aliases = new Map<string, string>();
  const aliasEntry = 'riff-subgit-alias';
  const visibilityEntry = 'riff-subgit-visibility';
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const store = (cwd: string) => join(getAgentDir(), 'pi-riff', 'subgit', hash(cwd));
  const visibilityFile = (cwd: string, name: string) => join(store(cwd), `${hash(name)}.visibility`);
  async function loadVisibility(cwd: string, name: string) {
    try {
      const value = await readFile(visibilityFile(cwd, name), 'utf8');
      if (value === 'hidden') hidden.add(name); else hidden.delete(name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      hidden.delete(name);
    }
  }
  async function loadAlias(cwd: string, name: string) {
    try {
      const alias = clean(await readFile(join(store(cwd), hash(name)), 'utf8'));
      if (alias) aliases.set(name, alias); else aliases.delete(name);
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  }
  function start(ctx: ExtensionContext) {
    stop(enabled && ctx.mode === 'tui');
    if (!enabled || ctx.mode !== 'tui') return;
    let active = true, previous: string | undefined, running: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const entries = await readdir(ctx.cwd, { withFileTypes: true }).catch(() => []);
      const dirs = entries.filter(e => e.isDirectory() && e.name !== '.git').map(e => e.name).sort();
      const rows: NonNullable<Awaited<ReturnType<typeof inspect>>>[] = [];
      for (let i = 0; active && i < dirs.length; i += 4) {
        for (const row of await Promise.all(dirs.slice(i, i + 4).map(async name => {
          await loadVisibility(ctx.cwd, name).catch(() => {});
          if (hidden.has(name)) return;
          const row = await inspect(ctx.cwd, name);
          if (!row) return;
          await loadAlias(ctx.cwd, name).catch(() => {});
          return { ...row, name: aliases.get(name) ?? clean(name) };
        }))) if (row) rows.push(row);
      }
      if (!active) return;
      const theme = ctx.ui.theme;
      const fields = ['dirty', 'files', 'ahead', 'behind'] as const;
      const widths = fields.map(k => Math.max(1, ...rows.map(r => r[k].length)));
      const nameWidth = Math.max(0, ...rows.map(r => visibleWidth(r.name)));
      const lines = rows.map(r => {
        const frame = (s: string) => fields.every(k => r[k] === '0') ? theme.fg('dim', s) : theme.bold(theme.fg('accent', s));
        const [dirty, files, ahead, behind] = fields.map((k, i) => theme.fg(r[k] === '0' ? 'dim' : 'warning', ['', '', '⇡', '⇣'][i] + r[k].padStart(widths[i])));
        return frame(r.name + ' '.repeat(nameWidth - visibleWidth(r.name)) + '[') + dirty + theme.fg('dim', '/') + files + ' ' + ahead + behind + frame(']') + ' ' + theme.fg('success', r.branch);
      });
      const display = lines.join('\n');
      if (display !== previous) ctx.ui.setWidget(key, lines.length ? lines : undefined, { placement: 'aboveEditor' });
      previous = display;
      timer = setTimeout(tick, 3000); timer.unref();
    };
    const tick = () => { clearTimeout(timer); return running ??= poll().finally(() => { running = undefined; }); };
    stop = (keepWidget = false) => { active = false; clearTimeout(timer); refresh = undefined; if (!keepWidget) ctx.ui.setWidget(key, undefined); stop = () => {}; };
    refresh = tick;
    return tick();
  }
  pi.on('resources_discover', async (_, ctx) => {
    hidden.clear();
    aliases.clear();
    const oldVisibility = new Map<string, boolean>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== 'custom' || (entry.customType !== visibilityEntry && entry.customType !== aliasEntry)) continue;
      const data: unknown = entry.data;
      if (!data || typeof data !== 'object' || !('cwd' in data) || data.cwd !== ctx.cwd ||
          !('name' in data) || typeof data.name !== 'string') continue;
      if (entry.customType === aliasEntry) {
        if ('alias' in data && typeof data.alias === 'string') {
          if (data.alias) aliases.set(data.name, clean(data.alias)); else aliases.delete(data.name);
        }
        continue;
      }
      if ('hidden' in data && typeof data.hidden === 'boolean') oldVisibility.set(data.name, data.hidden);
    }
    // Import old session-only aliases once; never overwrite newer shared choices.
    if (aliases.size || oldVisibility.size) {
      await mkdir(store(ctx.cwd), { recursive: true, mode: 0o700 });
      const imports = [
        ...Array.from(aliases, ([name, alias]) => [join(store(ctx.cwd), hash(name)), alias]),
        ...Array.from(oldVisibility, ([name, hide]) => [visibilityFile(ctx.cwd, name), hide ? 'hidden' : 'shown']),
      ];
      for (const [path, value] of imports) {
        try { await writeFile(path, value, { flag: 'wx', mode: 0o600 }); }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
      }
    }
    return start(ctx);
  });
  pi.on('session_shutdown', () => stop());
  const refreshOnly = async (ctx: ExtensionContext) => {
    if (refresh) await refresh(); else ctx.ui.notify('面板已关闭，可用 /subgit on 开启。', 'info');
  };
  pi.registerCommand('sgr', { description: '立即刷新子仓库状态', handler: (_, ctx) => refreshOnly(ctx) });
  pi.registerCommand('subgit', {
    description: '设置子仓库面板；/sgr 直接刷新',
    handler: async (args, ctx) => {
      const arg = args.trim();
      const setHidden = async (name: string, hiding: boolean) => {
        const dir = store(ctx.cwd);
        const temp = join(dir, randomUUID());
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(temp, hiding ? 'hidden' : 'shown', { mode: 0o600 });
        await rename(temp, visibilityFile(ctx.cwd, name));
        if (hiding) hidden.add(name); else hidden.delete(name);
        await start(ctx);
      };
      if (arg.toLowerCase() === 'r') return refreshOnly(ctx);
      if (!arg || arg === 'settings') {
        if (ctx.mode !== 'tui') { ctx.ui.notify('请在交互界面打开菜单。', 'info'); return; }
        const dirs = await readdir(ctx.cwd, { withFileTypes: true });
        const names = (await Promise.all(dirs.filter(d => d.isDirectory() && d.name !== '.git').map(async d =>
          await lstat(join(ctx.cwd, d.name, '.git')).catch(() => undefined) ? d.name : undefined
        ))).filter((n): n is string => n !== undefined).sort();
        await Promise.all(names.flatMap(name => [loadAlias(ctx.cwd, name), loadVisibility(ctx.cwd, name)]));
        const settings = () => ctx.ui.custom<'alias' | undefined>((tui, theme, _kb, done) => {
          const items: SettingItem[] = names.map((name, i) => ({ id: String(i), label: aliases.has(name) ? `${aliases.get(name)} · ${clean(name)}` : clean(name), currentValue: hidden.has(name) ? '☐' : '☑', values: ['☐', '☑'] }));
          if (names.length) items.push({ id: 'alias', label: '设置仓库简称…', currentValue: '', values: [''] });
          items.push({ id: 'panel', label: '面板', currentValue: enabled ? '开启' : '关闭', values: ['开启', '关闭'] },
            { id: 'refresh', label: '立即刷新 (R)', currentValue: '', values: [''] }, { id: 'done', label: '完成', currentValue: '', values: [''] });
          const refreshMenu = () => {
            if (!refresh) { ctx.ui.notify('面板已关闭。', 'info'); return; }
            void refresh().catch(() => ctx.ui.notify('子仓库刷新失败。', 'warning'));
          };
          const list = new SettingsList(items, 14, getSettingsListTheme(), (id, value) => {
            if (id === 'alias') { done('alias'); return; }
            if (id === 'done') { done(undefined); return; }
            if (id === 'refresh') { refreshMenu(); return; }
            if (id === 'panel') enabled = value === '开启';
            const update = id === 'panel' ? start(ctx) : setHidden(names[Number(id)], value === '☐');
            update?.catch(() => ctx.ui.notify('子仓库刷新失败。', 'warning'));
          }, () => done(undefined));
          const view = new Container();
          view.addChild(new Text(theme.fg('accent', '子仓库 · ↑↓ 选择，Enter 切换，R 刷新，Esc 完成'), 0, 0));
          view.addChild(list);
          return { render: w => view.render(w), invalidate: () => view.invalidate(), capturesViewportInput: list.capturesViewportInput,
            handleInput: data => { if (data === 'r' || data === 'R') refreshMenu(); else list.handleInput(data); tui.requestRender(); } };
        });
        while (await settings() === 'alias') {
          for (;;) {
            const choices = names.map((name, i) => `${i + 1}. ${clean(name)}${aliases.has(name) ? ` → ${aliases.get(name)}` : ''}`);
            const choice = await ctx.ui.select('选择仓库 · 可连续修改简称，Esc 返回设置', [...choices, '返回设置']);
            if (!choice || choice === '返回设置') break;
            const name = names[choices.indexOf(choice)];
            if (name === undefined) continue;
            const input = await ctx.ui.input(`${clean(name)} 的显示简称（留空恢复目录名）`, aliases.get(name) ?? clean(name));
            if (input === undefined) continue;
            const alias = clean(input.trim());
            const dir = store(ctx.cwd);
            const temp = join(dir, randomUUID());
            try {
              await mkdir(dir, { recursive: true, mode: 0o700 });
              await writeFile(temp, alias, { mode: 0o600 });
              await rename(temp, join(dir, hash(name)));
            } catch { ctx.ui.notify('简称未保存：无法写入 Pi 用户目录。', 'error'); continue; }
            if (alias) aliases.set(name, alias); else aliases.delete(name);
            await start(ctx);
          }
        }
        return;
      }
      const visibility = /^(hide|show)\s+(.+)$/.exec(arg);
      if (visibility) {
        const [, action, name] = visibility;
        const hiding = action === 'hide';
        const dirs = await readdir(ctx.cwd, { withFileTypes: true });
        if (!hidden.has(name) && (!dirs.some(d => d.name === name && d.isDirectory()) ||
            !await lstat(join(ctx.cwd, name, '.git')).catch(() => undefined))) {
          ctx.ui.notify('未找到该子仓库，请使用直接子目录名。', 'warning'); return;
        }
        await setHidden(name, hiding);
        return;
      }
      if (arg !== 'on' && arg !== 'off') { ctx.ui.notify(`subgit: ${enabled ? 'on' : 'off'} (/sgr 刷新；/subgit 设置；/subgit on|off)`, 'info'); return; }
      enabled = arg === 'on';
      await start(ctx);
    },
  });
}
