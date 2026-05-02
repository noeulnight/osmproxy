import { createHash } from "node:crypto";
import express, { type ErrorRequestHandler, type Express } from "express";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { AppConfig } from "./config";

type TileCoordinates = {
  z: string;
  x: string;
  y: string;
  ext: string;
};

type AppDependencies = {
  config: AppConfig;
  s3Client: Pick<S3Client, "send">;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
};

export function normalizeTilePath({ z, x, y, ext }: TileCoordinates): string {
  return `${z}/${x}/${y}.${ext}`;
}

async function streamToBuffer(stream: AsyncIterable<Uint8Array | Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
}

function getCacheState(lastModified: Date | undefined, cacheTtlMs: number, nowMs: number): {
  ageMs: number | null;
  expiresAt: string | null;
  stale: boolean;
} {
  if (!lastModified) {
    return {
      ageMs: null,
      expiresAt: null,
      stale: false
    };
  }

  const ageMs = nowMs - lastModified.getTime();

  return {
    ageMs,
    expiresAt: new Date(lastModified.getTime() + cacheTtlMs).toISOString(),
    stale: ageMs >= cacheTtlMs
  };
}

async function fetchAndStoreTile({
  bucket,
  objectKey,
  originUrl,
  existingBody,
  forceStore = false,
  s3Client,
  fetchFn
}: {
  bucket: string;
  objectKey: string;
  originUrl: string;
  existingBody?: Buffer;
  forceStore?: boolean;
  s3Client: Pick<S3Client, "send">;
  fetchFn: typeof fetch;
}): Promise<{ body: Buffer; contentType: string; cacheControl: string }> {
  const originResponse = await fetchFn(originUrl);

  if (originResponse.status === 404) {
    const error = new Error("Tile not found");
    Object.assign(error, { statusCode: 404 });
    throw error;
  }

  if (!originResponse.ok) {
    throw new Error(`Origin request failed with status ${originResponse.status}`);
  }

  const body = Buffer.from(await originResponse.arrayBuffer());
  const contentType = originResponse.headers.get("content-type") || "application/octet-stream";
  const cacheControl = originResponse.headers.get("cache-control") || "public, max-age=300";
  const hasChanged =
    !existingBody || createHash("sha256").update(existingBody).digest("hex") !== createHash("sha256").update(body).digest("hex");

  if (forceStore || hasChanged) {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl
      })
    );
  }

  return { body, contentType, cacheControl };
}

export function createApp({
  config,
  s3Client,
  fetchFn = globalThis.fetch,
  nowFn = Date.now
}: AppDependencies): Express {
  const app = express();
  const proxyMaps = Array.from(config.proxyMaps.keys());
  const staleRefreshes = new Map<string, Promise<void>>();

  function queueStaleRefresh(args: {
    bucket: string;
    objectKey: string;
    originUrl: string;
    existingBody: Buffer;
  }): void {
    if (staleRefreshes.has(args.objectKey)) {
      return;
    }

    const refreshPromise = fetchAndStoreTile({
      ...args,
      forceStore: true,
      s3Client,
      fetchFn
    })
      .then(() => undefined)
      .catch((error) => {
        console.error(`Failed to refresh stale tile: ${args.objectKey}`, error);
      })
      .finally(() => {
        staleRefreshes.delete(args.objectKey);
      });

    staleRefreshes.set(args.objectKey, refreshPromise);
  }

  app.get("/", (_req, res) => {
    res.json({
      maps: proxyMaps
    });
  });

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      maps: proxyMaps
    });
  });

  app.get("/tiles/:map/:z/:x/:y.:ext", async (req, res, next) => {
    const { map, z, x, y, ext } = req.params as { map: string } & TileCoordinates;
    const originBaseUrl = config.proxyMaps.get(map);

    if (!originBaseUrl) {
      res.status(404).json({ error: `Unknown map: ${map}` });
      return;
    }

    const tilePath = normalizeTilePath({ z, x, y, ext });
    const objectKey = `${map}/${tilePath}`;
    const originUrl = `${originBaseUrl}/${tilePath}`;

    try {
      const response = await s3Client.send(
        new GetObjectCommand({
          Bucket: config.s3Bucket,
          Key: objectKey
        })
      );

      if (!response.Body) {
        throw new Error("S3 response did not include a body.");
      }

      const body = await streamToBuffer(response.Body as AsyncIterable<Uint8Array | Buffer | string>);
      const contentType = response.ContentType || "application/octet-stream";
      const cacheControl = response.CacheControl || "public, max-age=300";
      const cacheState = getCacheState(response.LastModified, config.cacheTtlMs, nowFn());

      if (cacheState.stale) {
        queueStaleRefresh({
          bucket: config.s3Bucket,
          objectKey,
          originUrl,
          existingBody: body,
        });

        res.set("Content-Type", contentType);
        res.set("Cache-Control", cacheControl);
        res.set("X-Cache", "STALE");
        res.send(body);
        return;
      }

      res.set("Content-Type", contentType);
      res.set("Cache-Control", cacheControl);
      res.set("X-Cache", "HIT");
      res.send(body);
    } catch (error) {
      const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };

      if (candidate.name !== "NoSuchKey" && candidate.$metadata?.httpStatusCode !== 404) {
        next(error);
        return;
      }

      try {
        const fresh = await fetchAndStoreTile({
          bucket: config.s3Bucket,
          objectKey,
          originUrl,
          s3Client,
          fetchFn
        });

        res.set("Content-Type", fresh.contentType);
        res.set("Cache-Control", fresh.cacheControl);
        res.set("X-Cache", "MISS");
        res.send(fresh.body);
      } catch (originError) {
        const candidate = originError as { statusCode?: number };

        if (candidate.statusCode === 404) {
          res.status(404).json({ error: "Tile not found" });
          return;
        }

        next(originError);
      }
    }
  });

  app.get("/tiles/:map/:z/:x/:y.:ext/info", async (req, res, next) => {
    const { map, z, x, y, ext } = req.params as { map: string } & TileCoordinates;
    const originBaseUrl = config.proxyMaps.get(map);

    if (!originBaseUrl) {
      res.status(404).json({ error: `Unknown map: ${map}` });
      return;
    }

    const tilePath = normalizeTilePath({ z, x, y, ext });
    const objectKey = `${map}/${tilePath}`;
    const originUrl = `${originBaseUrl}/${tilePath}`;

    try {
      const response = await s3Client.send(
        new HeadObjectCommand({
          Bucket: config.s3Bucket,
          Key: objectKey
        })
      );

      const cacheState = getCacheState(response.LastModified, config.cacheTtlMs, nowFn());

      res.json({
        map,
        tilePath,
        bucket: config.s3Bucket,
        objectKey,
        originUrl,
        cached: true,
        cacheTtlMs: config.cacheTtlMs,
        stale: cacheState.stale,
        ageMs: cacheState.ageMs,
        expiresAt: cacheState.expiresAt,
        contentType: response.ContentType || null,
        cacheControl: response.CacheControl || null,
        contentLength: response.ContentLength ?? null,
        etag: response.ETag || null,
        lastModified: response.LastModified?.toISOString() || null
      });
    } catch (error) {
      const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };

      if (candidate.name === "NoSuchKey" || candidate.$metadata?.httpStatusCode === 404) {
        res.json({
          map,
          tilePath,
          bucket: config.s3Bucket,
          objectKey,
          originUrl,
          cached: false,
          cacheTtlMs: config.cacheTtlMs,
          stale: false,
          ageMs: null,
          expiresAt: null
        });
        return;
      }

      next(error);
    }
  });

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    console.error(error);
    res.status(500).json({ error: "Internal server error" });
  };

  app.use(errorHandler);

  return app;
}
