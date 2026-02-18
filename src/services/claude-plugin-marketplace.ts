import path from 'path';
import fs from 'fs-extra';
import { execFile } from 'child_process';
import { logger } from '../utils/logger';
import { craftdeskPluginMarketplaceConfig } from './craftdesk-plugin-marketplace-config';
import { claudeKnownMarketplaces } from './claude-known-marketplaces';

type MarketplaceJson = {
  name: string;
  owner: { name: string; email?: string };
  plugins: Array<{
    name: string;
    source: string;
    description?: string;
    version?: string;
  }>;
};

function execFileAsync(command: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, encoding: 'utf-8' }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function isMissingCommand(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT';
}

/**
 * Installs a local plugin directory into Claude Code via a generated local marketplace.
 *
 * Claude Code supports plugins either:
 * - Installed via marketplace (persisted in future sessions, copied to `~/.claude/plugins/cache`)
 * - Loaded via `claude --plugin-dir` (session-only)
 *
 * This service uses the marketplace method so the plugin becomes available to Claude Code.
 */
export class ClaudePluginMarketplace {
  private async marketplaceName(projectRoot: string): Promise<string> {
    const cfg = await craftdeskPluginMarketplaceConfig.readOrCreate(projectRoot);
    return cfg.marketplaceName;
  }

  private async ownerName(projectRoot: string): Promise<string> {
    const cfg = await craftdeskPluginMarketplaceConfig.readOrCreate(projectRoot);
    return cfg.ownerName || 'CraftDesk';
  }

  private marketplaceDir(projectRoot: string): string {
    return craftdeskPluginMarketplaceConfig.marketplaceRoot(projectRoot);
  }

  private marketplaceManifestPath(projectRoot: string): string {
    return path.join(this.marketplaceDir(projectRoot), '.claude-plugin', 'marketplace.json');
  }

  /**
   * Add or update a plugin entry in the local marketplace manifest and create a symlink.
   *
   * @param projectRoot - Workspace root directory
   * @param pluginName - Name of the plugin to register
   * @param pluginDir - Absolute path to the (staged) plugin directory
   * @param pluginMeta - Optional metadata to include in the marketplace manifest
   * @param pluginMeta.description - Optional human-readable description
   * @param pluginMeta.version - Optional semver version string
   */
  async upsertMarketplacePlugin(
    projectRoot: string,
    pluginName: string,
    pluginDir: string,
    pluginMeta?: { description?: string; version?: string }
  ): Promise<void> {
    const manifestPath = this.marketplaceManifestPath(projectRoot);
    await fs.ensureDir(path.dirname(manifestPath));

    const marketplaceDir = this.marketplaceDir(projectRoot);
    const pluginsDir = path.join(marketplaceDir, 'plugins');
    const linkedPluginDir = path.join(pluginsDir, pluginName);

    await fs.ensureDir(pluginsDir);

    // Keep marketplace sources within the marketplace directory (no `..`),
    // while still referencing the installed plugin directory.
    // Claude Code follows symlinks when copying plugins into its cache.
    if (await fs.pathExists(linkedPluginDir)) {
      await fs.remove(linkedPluginDir);
    }
    await fs.ensureSymlink(pluginDir, linkedPluginDir, 'dir');

    const sourceRel = `./plugins/${pluginName}`;

    const marketplace = await this.readOrCreateMarketplace(projectRoot);
    const idx = marketplace.plugins.findIndex(p => p.name === pluginName);

    const nextEntry = {
      name: pluginName,
      source: sourceRel,
      ...(pluginMeta?.description ? { description: pluginMeta.description } : {}),
      ...(pluginMeta?.version ? { version: pluginMeta.version } : {})
    };

    if (idx >= 0) {
      marketplace.plugins[idx] = { ...marketplace.plugins[idx], ...nextEntry };
    } else {
      marketplace.plugins.push(nextEntry);
    }

    await fs.writeFile(manifestPath, `${JSON.stringify(marketplace, null, 2)}\n`, 'utf-8');
  }

  /**
   * Returns the absolute path to the local marketplace directory.
   *
   * @param projectRoot - Workspace root directory
   * @returns Absolute path to `.craftdesk/plugin-marketplace`
   */
  dir(projectRoot: string): string {
    return this.marketplaceDir(projectRoot);
  }

  /**
   * Returns the marketplace name as configured in `marketplace.json`.
   *
   * @param projectRoot - Workspace root directory
   * @returns Marketplace name string (e.g. `craftdesk-myproject`)
   */
  async name(projectRoot: string): Promise<string> {
    return await this.marketplaceName(projectRoot);
  }

  /**
   * Register (or refresh) the local marketplace in Claude Code and update its cache.
   *
   * @param projectRoot - Workspace root directory
   */
  async ensureMarketplaceAdded(projectRoot: string): Promise<void> {
    const dir = this.marketplaceDir(projectRoot);
    const name = await this.marketplaceName(projectRoot);

    try {
      await execFileAsync('claude', ['plugin', 'marketplace', 'add', dir], projectRoot);
    } catch (error) {
      if (isMissingCommand(error)) {
        logger.debug('Claude CLI not found; skipping plugin marketplace add.');
      } else {
      const e = error as { message?: string; stdout?: string; stderr?: string };
      // Marketplace may already be added; Claude returns non-zero in some cases.
      logger.debug(`Marketplace add may have failed (continuing): ${e.message || String(error)}`);
      }
    }

    await claudeKnownMarketplaces.ensureDirectoryMarketplace(name, dir);

    // Refresh marketplace after we update the local manifest.
    // Claude Code caches marketplace data; update ensures it picks up new plugins.

    try {
      await execFileAsync('claude', ['plugin', 'marketplace', 'update', name], projectRoot);
    } catch (error) {
      if (isMissingCommand(error)) {
        logger.debug('Claude CLI not found; skipping plugin marketplace update.');
        return;
      }
      throw error;
    }
  }

  /**
   * Install a plugin from the local marketplace into Claude Code.
   *
   * @param projectRoot - Workspace root directory
   * @param pluginName - Name of the plugin to install
   * @param scope - Installation scope (`user` | `project` | `local`)
   */
  async installPlugin(projectRoot: string, pluginName: string, scope: 'local' | 'project' | 'user' = 'local'): Promise<void> {
    const marketplaceName = await this.marketplaceName(projectRoot);
    const spec = `${pluginName}@${marketplaceName}`;

    try {
      await execFileAsync('claude', ['plugin', 'install', spec, '--scope', scope], projectRoot);
    } catch (error) {
      if (isMissingCommand(error)) {
        logger.debug('Claude CLI not found; skipping plugin install.');
        return;
      }
      throw error;
    }
  }

  /**
   * Validate a plugin directory using `claude plugin validate`.
   *
   * @param projectRoot - Workspace root directory (used as cwd for Claude CLI)
   * @param pluginDir - Absolute path to the plugin directory to validate
   */
  async validatePlugin(projectRoot: string, pluginDir: string): Promise<void> {
    try {
      await execFileAsync('claude', ['plugin', 'validate', pluginDir], projectRoot);
    } catch (error) {
      if (isMissingCommand(error)) {
        logger.debug('Claude CLI not found; skipping plugin validation.');
        return;
      }
      throw error;
    }
  }

  private async readOrCreateMarketplace(projectRoot: string): Promise<MarketplaceJson> {
    const manifestPath = this.marketplaceManifestPath(projectRoot);

    if (await fs.pathExists(manifestPath)) {
      const parsed = await fs.readJson(manifestPath);
      return parsed as MarketplaceJson;
    }

    const name = await this.marketplaceName(projectRoot);
    const ownerName = await this.ownerName(projectRoot);
    const empty: MarketplaceJson = {
      name,
      owner: { name: ownerName },
      plugins: []
    };

    await fs.writeFile(manifestPath, `${JSON.stringify(empty, null, 2)}\n`, 'utf-8');
    return empty;
  }
}

export const claudePluginMarketplace = new ClaudePluginMarketplace();

