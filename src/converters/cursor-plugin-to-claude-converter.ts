import path from 'path';
import fs from 'fs-extra';
import { logger } from '../utils/logger';
import type { PluginManifest } from '../types/claude-settings';

type CursorPluginManifest = {
  name: string;
  version?: string;
  description?: string;
  author?: PluginManifest['author'];
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  logo?: unknown;
  rules?: unknown;
  [key: string]: unknown;
};

type ClaudeHooksConfig = Record<string, Array<{
  matcher?: string;
  hooks: Array<{
    type: 'command';
    command: string;
  }>;
}>>;

type CursorHooksInput =
  | Record<string, unknown>
  | Array<Record<string, unknown>>;

/**
 * Converts a Cursor plugin directory into a Claude Code plugin directory.
 *
 * This converter is designed for directory-level conversion (not single-file crafts),
 * supporting monorepos by operating on the already-extracted plugin directory.
 */
export class CursorPluginToClaudeConverter {
  /**
   * Convert Cursor plugin at sourceDir into Claude Code plugin at destDir.
   *
   * - Writes `.claude-plugin/plugin.json`
   * - Converts `hooks/hooks.json` if present
   * - Converts `rules/*.mdc` into `.claude/rules/<plugin-name>/*.md` (project-level)
   *
   * If `sourceDir === destDir`, the conversion runs in-place without copying component dirs.
   *
   * @param sourceDir - Path to the Cursor plugin directory (must contain `.cursor-plugin/plugin.json`)
   * @param destDir - Path to write the converted Claude Code plugin directory
   * @param projectRoot - Workspace root used to resolve `.claude/rules/` output path
   */
  async convert(sourceDir: string, destDir: string, projectRoot: string): Promise<void> {
    const cursorManifest = await this.readCursorManifest(sourceDir);
    const pluginName = cursorManifest.name;

    await fs.ensureDir(destDir);

    if (path.resolve(sourceDir) !== path.resolve(destDir)) {
      await this.copyComponents(sourceDir, destDir);
    }

    const claudeManifest = await this.buildClaudeManifest(cursorManifest, sourceDir);
    await this.writeClaudeManifest(destDir, claudeManifest);

    await this.convertHooks(sourceDir, destDir);
    await this.convertRules(sourceDir, projectRoot, pluginName);
  }

  private async readCursorManifest(pluginDir: string): Promise<CursorPluginManifest> {
    const manifestPath = path.join(pluginDir, '.cursor-plugin', 'plugin.json');
    if (!await fs.pathExists(manifestPath)) {
      throw new Error(`Cursor plugin manifest not found: ${manifestPath}`);
    }

    const raw = await fs.readFile(manifestPath, 'utf-8');
    const parsed = JSON.parse(raw) as CursorPluginManifest;

    if (!parsed?.name || typeof parsed.name !== 'string') {
      throw new Error(`Invalid Cursor plugin manifest (missing name): ${manifestPath}`);
    }

    return parsed;
  }

  private async writeClaudeManifest(destDir: string, manifest: PluginManifest): Promise<void> {
    const claudePluginDir = path.join(destDir, '.claude-plugin');
    await fs.ensureDir(claudePluginDir);
    const outPath = path.join(claudePluginDir, 'plugin.json');
    await fs.writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  }

  private async buildClaudeManifest(cursor: CursorPluginManifest, sourceDir: string): Promise<PluginManifest> {
    const manifest: PluginManifest = {
      name: cursor.name,
      ...(cursor.version && { version: cursor.version }),
      ...(cursor.description && { description: cursor.description }),
      ...(cursor.author && { author: cursor.author }),
      ...(cursor.homepage && { homepage: cursor.homepage }),
      ...(cursor.repository && { repository: cursor.repository }),
      ...(cursor.license && { license: cursor.license }),
      ...(cursor.keywords && { keywords: cursor.keywords })
    };

    const hooksPath = path.join(sourceDir, 'hooks', 'hooks.json');
    if (await fs.pathExists(hooksPath)) {
      manifest.hooks = 'hooks/hooks.json';
    }

    const mcpPath = path.join(sourceDir, '.mcp.json');
    if (await fs.pathExists(mcpPath)) {
      manifest.mcpServers = '.mcp.json';
    }

    return manifest;
  }

  private async copyComponents(sourceDir: string, destDir: string): Promise<void> {
    const toCopy = ['skills', 'agents', 'commands', 'hooks', '.mcp.json'];

    for (const rel of toCopy) {
      const src = path.join(sourceDir, rel);
      const dst = path.join(destDir, rel);
      if (!await fs.pathExists(src)) continue;
      await fs.copy(src, dst, { overwrite: true, errorOnExist: false });
    }
  }

  /**
   * Convert Cursor `hooks/hooks.json` into Claude Code hooks config (in-place supported).
   *
   * @param sourceDir - Directory containing `hooks/hooks.json` to read from
   * @param destDir - Directory to write the converted `hooks/hooks.json` into
   */
  async convertHooks(sourceDir: string, destDir: string): Promise<void> {
    const hooksPath = path.join(sourceDir, 'hooks', 'hooks.json');
    if (!await fs.pathExists(hooksPath)) return;

    let input: CursorHooksInput;
    try {
      input = await fs.readJson(hooksPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`Failed to parse Cursor hooks.json, leaving as-is: ${message}`);
      return;
    }

    const out = this.convertHooksObject(input);
    const outPath = path.join(destDir, 'hooks', 'hooks.json');
    await fs.ensureDir(path.dirname(outPath));
    await fs.writeFile(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf-8');
  }

  private convertHooksObject(input: CursorHooksInput): ClaudeHooksConfig {
    const out: ClaudeHooksConfig = {};

    const entries: Array<{ cursorEvent: string; hook: Record<string, unknown> }> = [];

    if (Array.isArray(input)) {
      for (const item of input) {
        const cursorEvent = typeof item.event === 'string' ? item.event : '';
        if (!cursorEvent) continue;
        entries.push({ cursorEvent, hook: item });
      }
    } else if (input && typeof input === 'object') {
      for (const [cursorEvent, value] of Object.entries(input)) {
        if (Array.isArray(value)) {
          for (const hook of value) {
            if (hook && typeof hook === 'object') {
              entries.push({ cursorEvent, hook: hook as Record<string, unknown> });
            }
          }
        } else if (value && typeof value === 'object') {
          entries.push({ cursorEvent, hook: value as Record<string, unknown> });
        }
      }
    }

    for (const { cursorEvent, hook } of entries) {
      const mapped = this.mapCursorEvent(cursorEvent);
      if (!mapped) {
        logger.warn(`Skipping unsupported Cursor hook event: ${cursorEvent}`);
        continue;
      }

      const matcherFromHook = typeof hook.matcher === 'string' ? hook.matcher : undefined;
      const matcher = matcherFromHook || mapped.matcher;

      const commandRaw = this.extractCursorHookCommand(hook);
      if (!commandRaw) {
        logger.warn(`Skipping hook without command for event: ${cursorEvent}`);
        continue;
      }

      const command = this.rewriteCommandPath(commandRaw);
      const entry = {
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: 'command' as const, command }]
      };

      if (!out[mapped.event]) out[mapped.event] = [];
      out[mapped.event].push(entry);
    }

    return out;
  }

  private extractCursorHookCommand(hook: Record<string, unknown>): string | null {
    if (typeof hook.command === 'string') return hook.command;
    if (typeof hook.script === 'string') return hook.script;
    if (typeof hook.run === 'string') return hook.run;
    return null;
  }

  private rewriteCommandPath(command: string): string {
    const trimmed = command.trim();
    const pluginRoot = '${' + 'CLAUDE_PLUGIN_ROOT}';
    if (trimmed.startsWith(`${pluginRoot}/`)) return trimmed;

    if (trimmed.startsWith('./')) {
      return `${pluginRoot}/` + trimmed.slice(2);
    }

    if (trimmed.startsWith('scripts/')) {
      return `${pluginRoot}/` + trimmed;
    }

    return trimmed;
  }

  private mapCursorEvent(cursorEvent: string): { event: string; matcher?: string } | null {
    const e = cursorEvent.trim();

    const mapping: Record<string, { event: string; matcher?: string }> = {
      preToolUse: { event: 'PreToolUse' },
      postToolUse: { event: 'PostToolUse' },
      beforeShellExecution: { event: 'PreToolUse', matcher: 'Bash' },
      afterShellExecution: { event: 'PostToolUse', matcher: 'Bash' },
      beforeMCPExecution: { event: 'PreToolUse', matcher: 'mcp__.*' },
      afterMCPExecution: { event: 'PostToolUse', matcher: 'mcp__.*' },
      beforeReadFile: { event: 'PreToolUse', matcher: 'Read' },
      afterFileEdit: { event: 'PostToolUse', matcher: 'Write|Edit' },
      beforeSubmitPrompt: { event: 'UserPromptSubmit' },
      preCompact: { event: 'PreCompact' },
      stop: { event: 'Stop' }
    };

    if (mapping[e]) return mapping[e];

    // Best-effort: convert camelCase to PascalCase for Claude event names
    // (only if it resembles a known Claude event family; otherwise skip).
    const pascal = e.length > 0 ? e[0].toUpperCase() + e.slice(1) : '';
    const allowed = new Set([
      'PreToolUse',
      'PostToolUse',
      'UserPromptSubmit',
      'PreCompact',
      'Stop'
    ]);
    if (allowed.has(pascal)) return { event: pascal };

    return null;
  }

  /**
   * Convert Cursor `rules/*.mdc` into Claude Code project rules under `.claude/rules/<plugin-name>/*.md`.
   *
   * @param sourceDir - Cursor plugin directory containing the `rules/` folder
   * @param projectRoot - Workspace root; converted rules are written to `<projectRoot>/.claude/rules/<pluginName>/`
   * @param pluginName - Plugin name used as the subdirectory name under `.claude/rules/`
   */
  async convertRules(sourceDir: string, projectRoot: string, pluginName: string): Promise<void> {
    const rulesDir = path.join(sourceDir, 'rules');
    if (!await fs.pathExists(rulesDir)) return;

    const entries = await fs.readdir(rulesDir, { withFileTypes: true });
    const ruleFiles = entries.filter(e => e.isFile() && e.name.endsWith('.mdc')).map(e => e.name);
    if (ruleFiles.length === 0) return;

    const outDir = path.join(projectRoot, '.claude', 'rules', pluginName);
    await fs.ensureDir(outDir);

    for (const fileName of ruleFiles) {
      const srcPath = path.join(rulesDir, fileName);
      const raw = await fs.readFile(srcPath, 'utf-8');
      const parsed = this.parseMdc(raw);
      const outContent = this.buildClaudeRuleMarkdown(parsed);
      const outName = fileName.replace(/\.mdc$/, '.md');
      await fs.writeFile(path.join(outDir, outName), outContent, 'utf-8');
    }
  }

  private parseMdc(raw: string): {
    description?: string;
    globs?: string[];
    alwaysApply?: boolean;
    body: string;
  } {
    const lines = raw.split(/\r?\n/);
    if (lines[0] !== '---') {
      return { body: raw.endsWith('\n') ? raw : `${raw}\n` };
    }

    let i = 1;
    const fmLines: string[] = [];
    while (i < lines.length && lines[i] !== '---') {
      fmLines.push(lines[i]);
      i++;
    }

    // If no closing frontmatter, treat as plain markdown
    if (i >= lines.length) {
      return { body: raw.endsWith('\n') ? raw : `${raw}\n` };
    }

    // Skip closing '---'
    i++;

    // Skip one optional blank line after frontmatter
    if (lines[i] === '') i++;

    const body = lines.slice(i).join('\n') + (raw.endsWith('\n') ? '' : '\n');
    const fm = this.parseCursorFrontmatter(fmLines);
    return { ...fm, body };
  }

  private parseCursorFrontmatter(lines: string[]): {
    description?: string;
    globs?: string[];
    alwaysApply?: boolean;
  } {
    let description: string | undefined;
    let alwaysApply: boolean | undefined;
    const globs: string[] = [];

    let mode: 'none' | 'globs' = 'none';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === 'globs:' || trimmed === 'globs: []') {
        mode = 'globs';
        continue;
      }

      if (mode === 'globs' && trimmed.startsWith('-')) {
        const item = trimmed.replace(/^-/, '').trim();
        globs.push(item.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1'));
        continue;
      }

      mode = 'none';

      const m = trimmed.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      const value = m[2];

      if (key === 'description') {
        description = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      }

      if (key === 'alwaysApply') {
        if (value === 'true') alwaysApply = true;
        if (value === 'false') alwaysApply = false;
      }
    }

    return {
      ...(description ? { description } : {}),
      ...(globs.length > 0 ? { globs } : {}),
      ...(typeof alwaysApply === 'boolean' ? { alwaysApply } : {})
    };
  }

  private buildClaudeRuleMarkdown(parsed: {
    description?: string;
    globs?: string[];
    alwaysApply?: boolean;
    body: string;
  }): string {
    const out: string[] = [];
    out.push('---');

    const shouldAlwaysApply = parsed.alwaysApply === true;
    const hasGlobs = Array.isArray(parsed.globs) && parsed.globs.length > 0;

    if (!shouldAlwaysApply && hasGlobs) {
      out.push('paths:');
      for (const g of parsed.globs ?? []) {
        out.push(`  - "${g}"`);
      }
    }

    out.push('---');
    out.push('');

    if (parsed.description) {
      out.push(`<!-- ${parsed.description} -->`);
      out.push('');
    }

    out.push(parsed.body.trimEnd());
    out.push('');

    return out.join('\n');
  }
}

