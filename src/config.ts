const DEFAULT_PORT = 3000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
export type AppConfig = {
  port: number;
  awsRegion: string;
  s3Bucket: string;
  s3Endpoint?: string;
  s3ForcePathStyle: boolean;
  cacheTtlMs: number;
  proxyMaps: Map<string, string>;
};

type EnvConfig = NodeJS.ProcessEnv & {
  PORT?: string;
  AWS_REGION?: string;
  S3_BUCKET?: string;
  S3_ENDPOINT?: string;
  S3_FORCE_PATH_STYLE?: string;
  CACHE_TTL_MS?: string;
  PROXY_MAPS?: string;
};

function parseInteger(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolean(value: string | undefined, fallback = false): boolean {
  if (value == null || value === "") {
    return fallback;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return fallback;
}

export function parseProxyMaps(value: string | undefined): Map<string, string> {
  if (!value) {
    throw new Error(
      "PROXY_MAPS is required. Example: base=https://tile.openstreetmap.org,satellite=https://tiles.example.com/satellite"
    );
  }

  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error("PROXY_MAPS must contain at least one map definition.");
  }

  const maps = new Map<string, string>();

  for (const entry of entries) {
    const [mapName, ...originParts] = entry.split("=");
    const normalizedMapName = mapName?.trim();
    const normalizedOrigin = originParts.join("=").trim().replace(/\/+$/g, "");

    if (!normalizedMapName || !normalizedOrigin) {
      throw new Error(`Invalid PROXY_MAPS entry: "${entry}"`);
    }

    maps.set(normalizedMapName, normalizedOrigin);
  }

  return maps;
}

export function loadConfig(env: EnvConfig = process.env): AppConfig {
  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) {
    throw new Error("S3_BUCKET is required.");
  }

  return {
    port: Number.parseInt(env.PORT ?? "", 10) || DEFAULT_PORT,
    awsRegion: env.AWS_REGION?.trim() || "ap-northeast-2",
    s3Bucket: bucket,
    s3Endpoint: env.S3_ENDPOINT?.trim() || undefined,
    s3ForcePathStyle: parseBoolean(env.S3_FORCE_PATH_STYLE, false),
    cacheTtlMs: parseInteger(env.CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS),
    proxyMaps: parseProxyMaps(env.PROXY_MAPS)
  };
}
