import {
  AUTH_BASE_URL_MODES,
  DEFAULT_DATABASE_BACKUP_MAX_ESTIMATED_BYTES,
  DEPLOYMENT_EXPOSURES,
  DEPLOYMENT_MODES,
  SECRET_PROVIDERS,
  STORAGE_PROVIDERS,
  type AuthBaseUrlMode,
  type DeploymentExposure,
  type DeploymentMode,
  type SecretProvider,
  type StorageProvider,
} from "@rudderhq/shared";
import { parse as parseEnvFileContents } from "dotenv";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfigFile } from "./config-file.js";
import {
  resolveDefaultBackupDir,
  resolveDefaultEmbeddedPostgresDir,
  resolveDefaultSecretsKeyFilePath,
  resolveDefaultStorageDir,
  resolveHomeAwarePath,
} from "./home-paths.js";
import { resolveEffectiveLocalEnvName } from "./local-runtime.js";
import { resolveRudderEnvPath } from "./paths.js";
import {
  parseMcpDeploymentPolicyEnv,
  type McpDeploymentAllowlists,
} from "./services/mcp/security-policy.js";
import type { RustFoundationMode } from "./services/rust-foundation-bridge.js";

function loadEnvFileWithoutOverride(filePath: string, blockedKeys?: ReadonlySet<string>): void {
  if (!existsSync(filePath)) return;

  const entries = parseEnvFileContents(readFileSync(filePath, "utf-8"));
  for (const [key, value] of Object.entries(entries)) {
    if (blockedKeys?.has(key)) continue;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function areSameFile(leftPath: string, rightPath: string) {
  if (!existsSync(leftPath) || !existsSync(rightPath)) {
    return leftPath === rightPath;
  }
  return realpathSync(leftPath) === realpathSync(rightPath);
}

function findWorkspaceRoot(startDir: string): string | null {
  let currentDir = resolve(startDir);

  while (true) {
    if (existsSync(resolve(currentDir, "pnpm-workspace.yaml")) || existsSync(resolve(currentDir, ".git"))) {
      return currentDir;
    }

    const nextDir = resolve(currentDir, "..");
    if (nextDir === currentDir) return null;
    currentDir = nextDir;
  }
}

function loadDistinctEnvFileWithoutOverride(
  filePath: string | null,
  loadedPaths: Set<string>,
  blockedKeys?: ReadonlySet<string>,
) {
  if (!filePath || !existsSync(filePath)) return;

  for (const loadedPath of loadedPaths) {
    if (areSameFile(loadedPath, filePath)) return;
  }

  loadEnvFileWithoutOverride(filePath, blockedKeys);
  loadedPaths.add(filePath);
}

const RUDDER_ENV_FILE_PATH = resolveRudderEnvPath();
const loadedEnvPaths = new Set<string>();
loadDistinctEnvFileWithoutOverride(RUDDER_ENV_FILE_PATH, loadedEnvPaths);

const blockedProjectEnvKeys = new Set<string>();
if (process.env.RUDDER_LOCAL_ENV?.trim()) {
  // Local env profiles must not inherit a shared cwd DATABASE_URL, or dev/prod_local/e2e
  // end up pointed at the same external database.
  blockedProjectEnvKeys.add("DATABASE_URL");
}

const CWD_ENV_PATH = resolve(process.cwd(), ".env");
loadDistinctEnvFileWithoutOverride(CWD_ENV_PATH, loadedEnvPaths, blockedProjectEnvKeys);

const WORKSPACE_ROOT = findWorkspaceRoot(process.cwd());
const WORKSPACE_ENV_PATH = WORKSPACE_ROOT ? resolve(WORKSPACE_ROOT, ".env") : null;
loadDistinctEnvFileWithoutOverride(WORKSPACE_ENV_PATH, loadedEnvPaths, blockedProjectEnvKeys);

type DatabaseMode = "embedded-postgres" | "postgres";

export interface Config {
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
  host: string;
  port: number;
  allowedHostnames: string[];
  workspacePreviewOrigin: string | undefined;
  authBaseUrlMode: AuthBaseUrlMode;
  authPublicBaseUrl: string | undefined;
  authDisableSignUp: boolean;
  databaseMode: DatabaseMode;
  databaseUrl: string | undefined;
  rustFoundationMode: RustFoundationMode;
  rustOrganizationBrandingMode: RustFoundationMode;
  rustProjectGoalSetMode: RustFoundationMode;
  rustFoundationBinaryPath: string | undefined;
  rustFoundationActorEnvelopeKey: string | undefined;
  rustPublicIngressMode?: "off" | "required";
  rustPublicIngressTrustedProxies?: string;
  embeddedPostgresDataDir: string;
  embeddedPostgresPort: number;
  databaseBackupEnabled: boolean;
  databaseBackupIntervalMinutes: number;
  databaseBackupRetentionDays: number;
  databaseBackupDir: string;
  databaseBackupMaxEstimatedBytes: number;
  serveUi: boolean;
  uiDevMiddleware: boolean;
  secretsProvider: SecretProvider;
  secretsStrictMode: boolean;
  secretsMasterKeyFilePath: string;
  storageProvider: StorageProvider;
  storageLocalDiskBaseDir: string;
  storageS3Bucket: string;
  storageS3Region: string;
  storageS3Endpoint: string | undefined;
  storageS3Prefix: string;
  storageS3ForcePathStyle: boolean;
  heartbeatSchedulerEnabled: boolean;
  heartbeatSchedulerIntervalMs: number;
  heartbeatRunTimeoutMs: number;
  heartbeatRunInactivityTimeoutMs: number;
  companyDeletionEnabled: boolean;
  mcpDeploymentAllowlists: McpDeploymentAllowlists;
}

function parsePositiveInt(rawValue: string | undefined): number | null {
  if (!rawValue) return null;
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

function parseRustFoundationMode(
  rawValue: string | undefined,
  defaultMode: RustFoundationMode = "off",
): RustFoundationMode {
  const value = rawValue?.trim() || defaultMode;
  if (value === "off" || value === "shadow" || value === "required") return value;
  throw new Error(
    `RUDDER_RUST_MEMBER_DIRECTORY_MODE must be off, shadow, or required; received ${value}`,
  );
}

function parsePositiveBytes(rawValue: string | undefined): number | null {
  const value = rawValue?.trim();
  if (!value) return null;
  const match = value.match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase() ?? "b";
  const multiplier =
    unit === "gb" || unit === "gib"
      ? 1024 ** 3
      : unit === "mb" || unit === "mib"
        ? 1024 ** 2
        : unit === "kb" || unit === "kib"
          ? 1024
          : 1;
  const parsed = Math.floor(amount * multiplier);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function normalizeWorkspacePreviewOrigin(rawValue: string | undefined): string | undefined {
  const value = rawValue?.trim();
  if (!value) return undefined;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("RUDDER_WORKSPACE_PREVIEW_ORIGIN must be a valid HTTP(S) origin");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("RUDDER_WORKSPACE_PREVIEW_ORIGIN must use http or https");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("RUDDER_WORKSPACE_PREVIEW_ORIGIN must contain only scheme, hostname, and optional port");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "::1", "[::1]", "preview.localhost"].includes(url.hostname)) {
    throw new Error("RUDDER_WORKSPACE_PREVIEW_ORIGIN must use https outside loopback development");
  }
  return url.origin;
}

export function resolveRustPublicIngressMode(
  value = process.env.RUDDER_RUST_PUBLIC_INGRESS_MODE,
  moduleUrl = import.meta.url,
): NonNullable<Config["rustPublicIngressMode"]> {
  // Published runtimes and Docker run dist/index.js with the platform payload
  // staged at build time. Raw source entry points keep their development mode.
  const compiled = basename(dirname(fileURLToPath(moduleUrl))) === "dist";
  const mode = value?.trim() || (compiled ? "required" : "off");
  if (mode !== "off" && mode !== "required") {
    throw new Error("RUDDER_RUST_PUBLIC_INGRESS_MODE must be off or required");
  }
  return mode;
}

export function loadConfig(): Config {
  const fileConfig = readConfigFile();
  const localEnv = resolveEffectiveLocalEnvName();
  const fileDatabaseMode =
    (fileConfig?.database.mode === "postgres" ? "postgres" : "embedded-postgres") as DatabaseMode;

  const fileDbUrl =
    fileDatabaseMode === "postgres"
      ? fileConfig?.database.connectionString
      : undefined;
  const fileDatabaseBackup = fileConfig?.database.backup;
  const fileSecrets = fileConfig?.secrets;
  const fileStorage = fileConfig?.storage;
  const strictModeFromEnv = process.env.RUDDER_SECRETS_STRICT_MODE;
  const secretsStrictMode =
    strictModeFromEnv !== undefined
      ? strictModeFromEnv === "true"
      : (fileSecrets?.strictMode ?? false);

  const providerFromEnvRaw = process.env.RUDDER_SECRETS_PROVIDER;
  const providerFromEnv =
    providerFromEnvRaw && SECRET_PROVIDERS.includes(providerFromEnvRaw as SecretProvider)
      ? (providerFromEnvRaw as SecretProvider)
      : null;
  const providerFromFile = fileSecrets?.provider;
  const secretsProvider: SecretProvider = providerFromEnv ?? providerFromFile ?? "local_encrypted";

  const storageProviderFromEnvRaw = process.env.RUDDER_STORAGE_PROVIDER;
  const storageProviderFromEnv =
    storageProviderFromEnvRaw && STORAGE_PROVIDERS.includes(storageProviderFromEnvRaw as StorageProvider)
      ? (storageProviderFromEnvRaw as StorageProvider)
      : null;
  const storageProvider: StorageProvider = storageProviderFromEnv ?? fileStorage?.provider ?? "local_disk";
  const storageLocalDiskBaseDir = resolveHomeAwarePath(
    process.env.RUDDER_STORAGE_LOCAL_DIR ??
      fileStorage?.localDisk?.baseDir ??
      resolveDefaultStorageDir(),
  );
  const storageS3Bucket = process.env.RUDDER_STORAGE_S3_BUCKET ?? fileStorage?.s3?.bucket ?? "rudder";
  const storageS3Region = process.env.RUDDER_STORAGE_S3_REGION ?? fileStorage?.s3?.region ?? "us-east-1";
  const storageS3Endpoint = process.env.RUDDER_STORAGE_S3_ENDPOINT ?? fileStorage?.s3?.endpoint ?? undefined;
  const storageS3Prefix = process.env.RUDDER_STORAGE_S3_PREFIX ?? fileStorage?.s3?.prefix ?? "";
  const storageS3ForcePathStyle =
    process.env.RUDDER_STORAGE_S3_FORCE_PATH_STYLE !== undefined
      ? process.env.RUDDER_STORAGE_S3_FORCE_PATH_STYLE === "true"
      : (fileStorage?.s3?.forcePathStyle ?? false);

  const deploymentModeFromEnvRaw = process.env.RUDDER_DEPLOYMENT_MODE;
  const deploymentModeFromEnv =
    deploymentModeFromEnvRaw && DEPLOYMENT_MODES.includes(deploymentModeFromEnvRaw as DeploymentMode)
      ? (deploymentModeFromEnvRaw as DeploymentMode)
      : null;
  const deploymentMode: DeploymentMode = deploymentModeFromEnv ?? fileConfig?.server.deploymentMode ?? "local_trusted";
  const deploymentExposureFromEnvRaw = process.env.RUDDER_DEPLOYMENT_EXPOSURE;
  const deploymentExposureFromEnv =
    deploymentExposureFromEnvRaw &&
    DEPLOYMENT_EXPOSURES.includes(deploymentExposureFromEnvRaw as DeploymentExposure)
      ? (deploymentExposureFromEnvRaw as DeploymentExposure)
      : null;
  const deploymentExposure: DeploymentExposure =
    deploymentMode === "local_trusted"
      ? "private"
      : (deploymentExposureFromEnv ?? fileConfig?.server.exposure ?? "private");
  const authBaseUrlModeFromEnvRaw = process.env.RUDDER_AUTH_BASE_URL_MODE;
  const authBaseUrlModeFromEnv =
    authBaseUrlModeFromEnvRaw &&
    AUTH_BASE_URL_MODES.includes(authBaseUrlModeFromEnvRaw as AuthBaseUrlMode)
      ? (authBaseUrlModeFromEnvRaw as AuthBaseUrlMode)
      : null;
  const publicUrlFromEnv = process.env.RUDDER_PUBLIC_URL;
  const authPublicBaseUrlRaw =
    process.env.RUDDER_AUTH_PUBLIC_BASE_URL ??
    process.env.BETTER_AUTH_URL ??
    process.env.BETTER_AUTH_BASE_URL ??
    publicUrlFromEnv ??
    fileConfig?.auth?.publicBaseUrl;
  const authPublicBaseUrl = authPublicBaseUrlRaw?.trim() || undefined;
  const authBaseUrlMode: AuthBaseUrlMode =
    authBaseUrlModeFromEnv ??
    fileConfig?.auth?.baseUrlMode ??
    (authPublicBaseUrl ? "explicit" : "auto");
  const disableSignUpFromEnv = process.env.RUDDER_AUTH_DISABLE_SIGN_UP;
  const authDisableSignUp: boolean =
    disableSignUpFromEnv !== undefined
      ? disableSignUpFromEnv === "true"
      : (fileConfig?.auth?.disableSignUp ?? false);
  const allowedHostnamesFromEnvRaw = process.env.RUDDER_ALLOWED_HOSTNAMES;
  const allowedHostnamesFromEnv = allowedHostnamesFromEnvRaw
    ? allowedHostnamesFromEnvRaw
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0)
    : null;
  const publicUrlHostname = authPublicBaseUrl
    ? (() => {
      try {
        return new URL(authPublicBaseUrl).hostname.trim().toLowerCase();
      } catch {
        return null;
      }
    })()
    : null;
  const allowedHostnames = Array.from(
    new Set(
      [
        ...(allowedHostnamesFromEnv ?? fileConfig?.server.allowedHostnames ?? []),
        ...(publicUrlHostname ? [publicUrlHostname] : []),
      ]
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  const companyDeletionEnvRaw = process.env.RUDDER_ENABLE_COMPANY_DELETION;
  const companyDeletionEnabled =
    companyDeletionEnvRaw !== undefined
      ? companyDeletionEnvRaw === "true"
      : deploymentMode === "local_trusted";
  const databaseBackupEnabled =
    process.env.RUDDER_DB_BACKUP_ENABLED !== undefined
      ? process.env.RUDDER_DB_BACKUP_ENABLED === "true"
      : (fileDatabaseBackup?.enabled ?? true);
  const databaseBackupIntervalMinutes = Math.max(
    1,
    Number(process.env.RUDDER_DB_BACKUP_INTERVAL_MINUTES) ||
      fileDatabaseBackup?.intervalMinutes ||
      60,
  );
  const databaseBackupRetentionDays = Math.max(
    1,
    Number(process.env.RUDDER_DB_BACKUP_RETENTION_DAYS) ||
      fileDatabaseBackup?.retentionDays ||
      30,
  );
  const databaseBackupDir = resolveHomeAwarePath(
    process.env.RUDDER_DB_BACKUP_DIR ??
      fileDatabaseBackup?.dir ??
      resolveDefaultBackupDir(),
  );
  const databaseBackupMaxEstimatedBytes =
    parsePositiveBytes(process.env.RUDDER_DB_BACKUP_MAX_ESTIMATED_BYTES) ??
    fileDatabaseBackup?.maxEstimatedBytes ??
    DEFAULT_DATABASE_BACKUP_MAX_ESTIMATED_BYTES;
  const embeddedPostgresPort = parsePositiveInt(process.env.RUDDER_EMBEDDED_POSTGRES_PORT)
    ?? fileConfig?.database.embeddedPostgresPort
    ?? 54329;
  const heartbeatRunTimeoutMsValue = process.env.HEARTBEAT_RUN_TIMEOUT_MS?.trim();
  const heartbeatRunTimeoutMsRaw = Number(heartbeatRunTimeoutMsValue);
  const heartbeatRunTimeoutMs =
    !heartbeatRunTimeoutMsValue
      ? 0
      : Number.isFinite(heartbeatRunTimeoutMsRaw)
        ? Math.max(0, heartbeatRunTimeoutMsRaw)
        : 0;
  const heartbeatRunInactivityTimeoutMsValue = process.env.HEARTBEAT_RUN_INACTIVITY_TIMEOUT_MS?.trim();
  const heartbeatRunInactivityTimeoutMsRaw = Number(heartbeatRunInactivityTimeoutMsValue);
  const heartbeatRunInactivityTimeoutMs =
    !heartbeatRunInactivityTimeoutMsValue
      ? 0
      : Number.isFinite(heartbeatRunInactivityTimeoutMsRaw)
        ? Math.max(0, heartbeatRunInactivityTimeoutMsRaw)
        : 0;
  const rustFoundationMode = parseRustFoundationMode(
    process.env.RUDDER_RUST_MEMBER_DIRECTORY_MODE,
    "required",
  );
  const rustOrganizationBrandingMode = parseRustFoundationMode(process.env.RUDDER_RUST_ORGANIZATION_BRANDING_MODE);
  const rustProjectGoalSetMode = parseRustFoundationMode(
    process.env.RUDDER_RUST_PROJECT_GOAL_SET_MODE,
    "required",
  );
  const rustFoundationBinaryPath = process.env.RUDDER_SERVER_FOUNDATION_PATH?.trim() || undefined;
  const rustFoundationActorEnvelopeKey = process.env.RUDDER_NATIVE_ACTOR_ENVELOPE_KEY?.trim() || undefined;
  const rustPublicIngressMode = resolveRustPublicIngressMode();
  const mcpDeploymentAllowlists = parseMcpDeploymentPolicyEnv(process.env);

  return {
    deploymentMode,
    deploymentExposure,
    host: process.env.HOST ?? fileConfig?.server.host ?? "127.0.0.1",
    port: Number(process.env.PORT) || fileConfig?.server.port || 3100,
    allowedHostnames,
    workspacePreviewOrigin: normalizeWorkspacePreviewOrigin(process.env.RUDDER_WORKSPACE_PREVIEW_ORIGIN),
    authBaseUrlMode,
    authPublicBaseUrl,
    authDisableSignUp,
    databaseMode: fileDatabaseMode,
    databaseUrl: process.env.DATABASE_URL ?? fileDbUrl,
    rustFoundationMode,
    rustOrganizationBrandingMode,
    rustProjectGoalSetMode,
    rustFoundationBinaryPath,
    rustFoundationActorEnvelopeKey,
    rustPublicIngressMode,
    rustPublicIngressTrustedProxies: process.env.RUDDER_RUST_PUBLIC_INGRESS_TRUSTED_PROXIES?.trim() || undefined,
    embeddedPostgresDataDir: resolveHomeAwarePath(
      fileConfig?.database.embeddedPostgresDataDir ?? resolveDefaultEmbeddedPostgresDir(),
    ),
    embeddedPostgresPort,
    databaseBackupEnabled,
    databaseBackupIntervalMinutes,
    databaseBackupRetentionDays,
    databaseBackupDir,
    databaseBackupMaxEstimatedBytes,
    serveUi:
      process.env.SERVE_UI !== undefined
        ? process.env.SERVE_UI === "true"
        : fileConfig?.server.serveUi ?? true,
    uiDevMiddleware: process.env.RUDDER_UI_DEV_MIDDLEWARE === "true",
    secretsProvider,
    secretsStrictMode,
    secretsMasterKeyFilePath:
      resolveHomeAwarePath(
        process.env.RUDDER_SECRETS_MASTER_KEY_FILE ??
          fileSecrets?.localEncrypted.keyFilePath ??
          resolveDefaultSecretsKeyFilePath(),
      ),
    storageProvider,
    storageLocalDiskBaseDir,
    storageS3Bucket,
    storageS3Region,
    storageS3Endpoint,
    storageS3Prefix,
    storageS3ForcePathStyle,
    heartbeatSchedulerEnabled: process.env.HEARTBEAT_SCHEDULER_ENABLED !== "false",
    heartbeatSchedulerIntervalMs: Math.max(10000, Number(process.env.HEARTBEAT_SCHEDULER_INTERVAL_MS) || 30000),
    heartbeatRunTimeoutMs,
    heartbeatRunInactivityTimeoutMs,
    companyDeletionEnabled,
    mcpDeploymentAllowlists,
  };
}
