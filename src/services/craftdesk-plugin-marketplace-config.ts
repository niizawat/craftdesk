import fs from 'fs-extra';
import path from 'path';
import { logger } from '../utils/logger';
import { configManager } from './config-manager';

/** Allowed scopes for `claude plugin install --scope`. */
export type ClaudePluginInstallScope = 'user' | 'project';

/** Persisted configuration for CraftDesk's local Claude Code plugin marketplace. */
export type CraftdeskPluginMarketplaceConfig = {
  /** Unique marketplace name used to identify this project's marketplace (e.g. `craftdesk-myproject`). */
  marketplaceName: string;
  /** Default installation scope for plugins registered via this marketplace. */
  scope: ClaudePluginInstallScope;
  /** Display name for the marketplace owner shown in Claude Code. */
  ownerName?: string;
};

const DEFAULT_OWNER_NAME = 'CraftDesk';
const DEFAULT_SCOPE: ClaudePluginInstallScope = 'project';

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .replace(/-+/g, '-')
    .slice(0, 60);
}

function deriveMarketplaceName(projectRoot: string, craftdeskProjectName?: string): string {
  const base = craftdeskProjectName?.trim() || path.basename(projectRoot);
  const slug = slugify(base) || slugify(path.basename(projectRoot)) || 'project';
  return `craftdesk-${slug}`;
}

function normalizeScope(scope: unknown): ClaudePluginInstallScope | null {
  if (scope === 'user' || scope === 'project') return scope;
  return null;
}

/** Manages `.craftdesk/plugin-marketplace/marketplace.json` for CraftDesk's local Claude Code marketplace. */
export class CraftdeskPluginMarketplaceConfigManager {
  /**
   * Returns the absolute path to the `.craftdesk/plugin-marketplace` directory.
   *
   * @param projectRoot - Workspace root directory
   * @returns Absolute path to the marketplace root
   */
  marketplaceRoot(projectRoot: string): string {
    return path.join(projectRoot, '.craftdesk', 'plugin-marketplace');
  }

  /**
   * Returns the absolute path to `marketplace.json` inside the marketplace root.
   *
   * @param projectRoot - Workspace root directory
   * @returns Absolute path to the config file
   */
  configPath(projectRoot: string): string {
    return path.join(this.marketplaceRoot(projectRoot), 'marketplace.json');
  }

  /**
   * Read and return the marketplace config, creating it with defaults if absent.
   *
   * @param projectRoot - Workspace root directory
   * @param overrides - Optional values to override before writing back
   * @returns The resolved (and persisted) marketplace config
   */
  async readOrCreate(
    projectRoot: string,
    overrides?: Partial<Pick<CraftdeskPluginMarketplaceConfig, 'scope' | 'ownerName' | 'marketplaceName'>>
  ): Promise<CraftdeskPluginMarketplaceConfig> {
    const cfgPath = this.configPath(projectRoot);
    await fs.ensureDir(path.dirname(cfgPath));

    let existing: CraftdeskPluginMarketplaceConfig | null = null;
    if (await fs.pathExists(cfgPath)) {
      try {
        const parsed = await fs.readJson(cfgPath);
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as Partial<CraftdeskPluginMarketplaceConfig>;
          const scope = normalizeScope(obj.scope) || DEFAULT_SCOPE;
          const marketplaceName = typeof obj.marketplaceName === 'string' ? obj.marketplaceName : '';
          const ownerName = typeof obj.ownerName === 'string' ? obj.ownerName : undefined;
          existing = {
            marketplaceName,
            scope,
            ...(ownerName ? { ownerName } : {})
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Failed to read CraftDesk plugin marketplace config (recreating): ${message}`);
      }
    }

    const craftdeskJson = await configManager.getCraftDeskJson().catch(() => null);
    const derivedName = deriveMarketplaceName(projectRoot, craftdeskJson?.name);

    const next: CraftdeskPluginMarketplaceConfig = {
      marketplaceName: existing?.marketplaceName?.trim() || derivedName,
      scope: existing?.scope || DEFAULT_SCOPE,
      ownerName: existing?.ownerName || DEFAULT_OWNER_NAME
    };

    if (overrides?.marketplaceName && typeof overrides.marketplaceName === 'string') {
      next.marketplaceName = overrides.marketplaceName;
    }
    if (overrides?.ownerName && typeof overrides.ownerName === 'string') {
      next.ownerName = overrides.ownerName;
    }
    if (overrides?.scope) {
      const normalized = normalizeScope(overrides.scope);
      if (normalized) next.scope = normalized;
    }

    const shouldWrite =
      !existing ||
      existing.marketplaceName !== next.marketplaceName ||
      existing.scope !== next.scope ||
      existing.ownerName !== next.ownerName;

    if (shouldWrite) {
      await fs.writeFile(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
    }

    return next;
  }

  /**
   * Persist a new default installation scope.
   *
   * @param projectRoot - Workspace root directory
   * @param scope - The new scope to persist (`user` | `project`)
   * @returns The updated marketplace config
   */
  async setScope(projectRoot: string, scope: ClaudePluginInstallScope): Promise<CraftdeskPluginMarketplaceConfig> {
    return await this.readOrCreate(projectRoot, { scope });
  }
}

export const craftdeskPluginMarketplaceConfig = new CraftdeskPluginMarketplaceConfigManager();
