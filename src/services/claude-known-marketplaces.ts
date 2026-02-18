import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';

type KnownMarketplaceEntry = {
  source: { source: 'directory'; path: string } | Record<string, unknown>;
  installLocation?: string;
  lastUpdated?: string;
  [key: string]: unknown;
};

type KnownMarketplacesJson = Record<string, KnownMarketplaceEntry>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function knownMarketplacesPath(): string {
  return path.join(os.homedir(), '.claude', 'plugins', 'known_marketplaces.json');
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.ensureDir(dir);

  const tmpPath = path.join(dir, `.known_marketplaces.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
  await fs.move(tmpPath, filePath, { overwrite: true });
}

/** Manages entries in Claude Code's global `~/.claude/plugins/known_marketplaces.json`. */
export class ClaudeKnownMarketplaces {
  /**
   * Returns the absolute path to the known_marketplaces.json file.
   *
   * @returns Absolute path string
   */
  path(): string {
    return knownMarketplacesPath();
  }

  /**
   * Reads and returns the known_marketplaces.json as a plain object; returns `{}` on error.
   *
   * @returns Parsed known marketplaces object
   */
  async read(): Promise<KnownMarketplacesJson> {
    const filePath = this.path();
    if (!await fs.pathExists(filePath)) return {};

    try {
      const parsed = await fs.readJson(filePath);
      if (!isPlainObject(parsed)) return {};
      return parsed as KnownMarketplacesJson;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`Failed to read ${filePath} (treating as empty): ${message}`);
      return {};
    }
  }

  /**
   * Ensure a directory marketplace is present in Claude Code known marketplaces.
   *
   * - If missing: add it.
   * - If present with same directory path: refresh `installLocation` and `lastUpdated`.
   * - If present but points elsewhere: warn and leave unchanged.
   *
   * @param marketplaceName - Unique marketplace name used as the JSON key
   * @param marketplaceDir - Absolute path to the local marketplace directory
   */
  async ensureDirectoryMarketplace(marketplaceName: string, marketplaceDir: string): Promise<void> {
    const isTestEnv =
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST !== undefined ||
      process.env.VITEST_WORKER_ID !== undefined;
    if (isTestEnv) return;

    const filePath = this.path();
    const current = await this.read();

    const existing = current[marketplaceName];
    const desiredSource = { source: 'directory' as const, path: marketplaceDir };

    if (!existing) {
      current[marketplaceName] = {
        source: desiredSource,
        installLocation: marketplaceDir,
        lastUpdated: new Date().toISOString()
      };
    } else {
      const src = existing.source;
      const isDirectorySource =
        isPlainObject(src) &&
        src.source === 'directory' &&
        typeof (src as { path?: unknown }).path === 'string';

      if (isDirectorySource) {
        const existingPath = (src as { path: string }).path;
        if (existingPath !== marketplaceDir) {
          logger.warn(
            `Known marketplace '${marketplaceName}' already exists with a different path; leaving unchanged.\n` +
            `- existing: ${existingPath}\n` +
            `- desired:  ${marketplaceDir}`
          );
          return;
        }

        current[marketplaceName] = {
          ...existing,
          source: desiredSource,
          installLocation: marketplaceDir,
          lastUpdated: new Date().toISOString()
        };
      } else {
        logger.warn(
          `Known marketplace '${marketplaceName}' already exists but is not a directory source; leaving unchanged.`
        );
        return;
      }
    }

    await atomicWriteJson(filePath, current);
  }
}

export const claudeKnownMarketplaces = new ClaudeKnownMarketplaces();
