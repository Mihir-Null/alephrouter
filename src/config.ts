/**
 * ClawRouter Config — loads external configuration from freerouter.config.json
 * Zero external deps. Falls back to hardcoded defaults if no config file exists.
 *
 * Config file search order:
 *   1. FREEROUTER_CONFIG env var
 *   2. ./freerouter.config.json (cwd)
 *   3. ~/.config/freerouter/config.json
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { logger } from "./logger.js";

// ─── Config Types ───

export type AuthConfig = {
  type: "openclaw" | "env" | "file" | "keychain";
  key?: string;           // env var name for type=env
  profilesPath?: string;  // for type=openclaw
  filePath?: string;      // for type=file
  service?: string;       // for type=keychain
  account?: string;       // for type=keychain
};

export type ProviderConfigEntry = {
  baseUrl: string;
  headers?: Record<string, string>;
  auth?: AuthConfig;
};

export type TierMapping = {
  primary: string;
  fallback: string[];
};

export type FreeRouterConfig = {
  port: number;
  host: string;
  providers: Record<string, ProviderConfigEntry>;
  tiers: Record<string, TierMapping>;
  agenticTiers?: Record<string, TierMapping>;
  tierBoundaries?: {
    simpleMedium: number;
    mediumComplex: number;
    complexReasoning: number;
  };
  auth: {
    default: string;
    [strategy: string]: unknown;
  };
  scoring?: Record<string, unknown>;
};

// ─── Defaults (current hardcoded behavior) ───

const DEFAULT_CONFIG: FreeRouterConfig = {
  port: 18800,
  host: "127.0.0.1",
  providers: {
    litellm: {
      baseUrl: "http://localhost:4000",
      auth: { type: "env", key: "LITELLM_API_KEY" },
    },
  },
  tiers: {
    SIMPLE:    { primary: "anthropic/claude-haiku-4-5-20251001", fallback: [] },
    MEDIUM:    { primary: "anthropic/claude-sonnet-4-5", fallback: ["anthropic/claude-opus-4-6"] },
    COMPLEX:   { primary: "anthropic/claude-opus-4-6", fallback: ["anthropic/claude-sonnet-4-5"] },
    REASONING: { primary: "anthropic/claude-opus-4-6", fallback: ["anthropic/claude-sonnet-4-5"] },
  },
  agenticTiers: {
    SIMPLE:    { primary: "anthropic/claude-haiku-4-5-20251001", fallback: [] },
    MEDIUM:    { primary: "anthropic/claude-sonnet-4-5", fallback: ["anthropic/claude-opus-4-6"] },
    COMPLEX:   { primary: "anthropic/claude-opus-4-6", fallback: ["anthropic/claude-sonnet-4-5"] },
    REASONING: { primary: "anthropic/claude-opus-4-6", fallback: ["anthropic/claude-sonnet-4-5"] },
  },
  auth: {
    default: "openclaw",
    openclaw: {
      type: "openclaw",
      profilesPath: "~/.openclaw/agents/main/agent/auth-profiles.json",
    },
  },
};

// ─── Singleton ───

let _config: FreeRouterConfig | null = null;
let _configPath: string | null = null;

/**
 * Deep-merge source into target (source wins). Arrays are replaced, not merged.
 */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const sv = source[key];
    const tv = target[key];
    if (sv && typeof sv === "object" && !Array.isArray(sv) && tv && typeof tv === "object" && !Array.isArray(tv)) {
      result[key] = deepMerge(tv as Record<string, unknown>, sv as Record<string, unknown>);
    } else {
      result[key] = sv;
    }
  }
  return result;
}

/**
 * Find config file path.
 */
function findConfigFile(): string | null {
  // 1. Env var
  const envPath = process.env.FREEROUTER_CONFIG;
  if (envPath && existsSync(envPath)) return envPath;

  // 2. CWD
  const cwdPath = join(process.cwd(), "freerouter.config.json");
  if (existsSync(cwdPath)) return cwdPath;

  // 3. ~/.config/freerouter/config.json
  const homePath = join(homedir(), ".config", "freerouter", "config.json");
  if (existsSync(homePath)) return homePath;

  return null;
}

/**
 * Load config from file, merging with defaults.
 */
export function loadConfig(): FreeRouterConfig {
  const configPath = findConfigFile();

  if (!configPath) {
    logger.info("No freerouter.config.json found, using built-in defaults");
    _config = { ...DEFAULT_CONFIG };
    _configPath = null;
    return _config;
  }

  try {
    const raw = readFileSync(configPath, "utf-8");
    const fileConfig = JSON.parse(raw) as Partial<FreeRouterConfig>;

    // Deep-merge file config over defaults
    _config = deepMerge(DEFAULT_CONFIG as unknown as Record<string, unknown>, fileConfig as unknown as Record<string, unknown>) as unknown as FreeRouterConfig;
    _configPath = configPath;

    logger.info(`Loaded config from ${configPath}`);
    logger.info(`  Providers: ${Object.keys(_config.providers).join(", ")}`);
    logger.info(`  Tiers: ${Object.keys(_config.tiers).join(", ")}`);

    return _config;
  } catch (err) {
    logger.error(`Failed to load config from ${configPath}:`, err);
    logger.info("Falling back to built-in defaults");
    _config = { ...DEFAULT_CONFIG };
    _configPath = null;
    return _config;
  }
}

/**
 * Reload config from file (for /reload endpoint).
 */
export function reloadConfig(): FreeRouterConfig {
  _config = null;
  return loadConfig();
}

/**
 * Get the current config (loads if not yet loaded).
 */
export function getConfig(): FreeRouterConfig {
  if (!_config) return loadConfig();
  return _config;
}

/**
 * Get config path (null if using defaults).
 */
export function getConfigPath(): string | null {
  return _configPath;
}

/**
 * Get sanitized config for display (no secrets).
 */
export function getSanitizedConfig(): Record<string, unknown> {
  const cfg = getConfig();
  const sanitized = JSON.parse(JSON.stringify(cfg));

  // Redact auth keys
  if (sanitized.auth) {
    for (const [key, val] of Object.entries(sanitized.auth)) {
      if (key === "default") continue;
      if (val && typeof val === "object" && (val as any).profilesPath) {
        (val as any).profilesPath = "***";
      }
    }
  }

  // Redact provider auth
  for (const prov of Object.values(sanitized.providers ?? {})) {
    if ((prov as any).auth?.key) {
      (prov as any).auth.key = "***";
    }
  }

  return sanitized;
}

// Export defaults for backward compat
export { DEFAULT_CONFIG };
