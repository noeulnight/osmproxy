import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { Express } from "express";
import { createApp } from "../src/app";
import { loadConfig, type AppConfig } from "../src/config";

function createConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  return loadConfig({
    PORT: "3000",
    AWS_REGION: "ap-northeast-2",
    S3_BUCKET: "tiles",
    CACHE_TTL_MS: "60000",
    PROXY_MAPS: "base=https://tile.openstreetmap.org",
    ...overrides
  });
}

async function createServer(app: Express): Promise<{ server: http.Server; port: number }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, () => {
      const address = server.address() as AddressInfo;
      resolve({
        server,
        port: address.port
      });
    });
  });
}

async function request({ port, path }: { port: number; path: string }): Promise<{
  statusCode: number | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET"
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    req.on("error", reject);
    req.end();
  });
}

async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();

  while (true) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - startedAt >= timeoutMs) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

test("fetches a tile from origin, writes it to s3, then serves subsequent requests from s3", async () => {
  const storedObjects = new Map<string, { body: Buffer; contentType: string; cacheControl: string }>();
  let fetchCount = 0;
  const app = createApp({
    config: createConfig(),
    nowFn: () => new Date("2026-04-30T12:00:30.000Z").getTime(),
    s3Client: {
      async send(command) {
        if (command instanceof GetObjectCommand) {
          const key = command.input.Key as string;
          const stored = storedObjects.get(key);

          if (!stored) {
            const error = new Error("missing");
            Object.assign(error, {
              name: "NoSuchKey",
              $metadata: { httpStatusCode: 404 }
            });
            throw error;
          }

          return {
            Body: Readable.from([stored.body]),
            ContentType: stored.contentType,
            CacheControl: stored.cacheControl,
            LastModified: new Date("2026-04-30T12:00:00.000Z")
          };
        }

        if (command instanceof PutObjectCommand) {
          storedObjects.set(command.input.Key as string, {
            body: Buffer.from(command.input.Body as Buffer),
            contentType: command.input.ContentType as string,
            cacheControl: command.input.CacheControl as string
          });
          return {};
        }

        throw new Error("unexpected command");
      }
    },
    fetchFn: async (input) => {
      fetchCount += 1;
      assert.equal(input, "https://tile.openstreetmap.org/1/2/3.png");
      return new Response(Buffer.from("tile-data"), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=60"
        }
      });
    }
  });

  const { server, port } = await createServer(app);

  try {
    const first = await request({ port, path: "/tiles/base/1/2/3.png" });
    const second = await request({ port, path: "/tiles/base/1/2/3.png" });

    assert.equal(first.statusCode, 200);
    assert.equal(first.body, "tile-data");
    assert.equal(first.headers["x-cache"], "MISS");
    assert.equal(storedObjects.has("base/1/2/3.png"), true);
    assert.equal(second.statusCode, 200);
    assert.equal(second.body, "tile-data");
    assert.equal(second.headers["x-cache"], "HIT");
    assert.equal(fetchCount, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("returns supported maps at the root path", async () => {
  const app = createApp({
    config: createConfig({
      PROXY_MAPS: "base=https://tile.openstreetmap.org,satellite=https://tiles.example.com/satellite"
    }),
    s3Client: {
      async send() {
        throw new Error("should not be called");
      }
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/" });
    assert.equal(response.statusCode, 200);

    const payload = JSON.parse(response.body) as {
      maps: string[];
    };

    assert.deepEqual(payload.maps, ["base", "satellite"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("rejects maps that are not preconfigured in env", async () => {
  const app = createApp({
    config: createConfig(),
    s3Client: {
      async send() {
        throw new Error("should not be called");
      }
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/unknown/1/2/3.png" });
    assert.equal(response.statusCode, 404);
    assert.match(response.body, /Unknown map/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("returns 404 when both s3 and origin miss the tile", async () => {
  const app = createApp({
    config: createConfig(),
    s3Client: {
      async send() {
        const error = new Error("missing");
        Object.assign(error, {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 }
        });
        throw error;
      }
    },
    fetchFn: async () => {
      return new Response(null, { status: 404 });
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/base/1/2/3.png" });
    assert.equal(response.statusCode, 404);
    assert.match(response.body, /Tile not found/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("returns cache metadata when the tile exists in s3", async () => {
  const app = createApp({
    config: createConfig(),
    nowFn: () => new Date("2026-04-30T12:00:30.000Z").getTime(),
    s3Client: {
      async send(command) {
        if (command instanceof HeadObjectCommand) {
          assert.equal(command.input.Key, "base/1/2/3.png");
          return {
            ContentType: "image/png",
            CacheControl: "public, max-age=60",
            ContentLength: 9,
            ETag: "\"abc123\"",
            LastModified: new Date("2026-04-30T12:00:00.000Z")
          };
        }

        throw new Error("unexpected command");
      }
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/base/1/2/3.png/info" });
    assert.equal(response.statusCode, 200);

    const payload = JSON.parse(response.body) as {
      cached: boolean;
      map: string;
      tilePath: string;
      bucket: string;
      objectKey: string;
      originUrl: string;
      contentType: string;
      cacheControl: string;
      contentLength: number;
      etag: string;
      lastModified: string;
      cacheTtlMs: number;
      stale: boolean;
      ageMs: number;
      expiresAt: string;
    };

    assert.equal(payload.cached, true);
    assert.equal(payload.map, "base");
    assert.equal(payload.tilePath, "1/2/3.png");
    assert.equal(payload.bucket, "tiles");
    assert.equal(payload.objectKey, "base/1/2/3.png");
    assert.equal(payload.originUrl, "https://tile.openstreetmap.org/1/2/3.png");
    assert.equal(payload.cacheTtlMs, 60000);
    assert.equal(payload.stale, false);
    assert.equal(payload.ageMs, 30000);
    assert.equal(payload.expiresAt, "2026-04-30T12:01:00.000Z");
    assert.equal(payload.contentType, "image/png");
    assert.equal(payload.cacheControl, "public, max-age=60");
    assert.equal(payload.contentLength, 9);
    assert.equal(payload.etag, "\"abc123\"");
    assert.equal(payload.lastModified, "2026-04-30T12:00:00.000Z");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("returns uncached metadata when the tile is absent from s3", async () => {
  const app = createApp({
    config: createConfig(),
    s3Client: {
      async send(command) {
        if (command instanceof HeadObjectCommand) {
          const error = new Error("missing");
          Object.assign(error, {
            name: "NoSuchKey",
            $metadata: { httpStatusCode: 404 }
          });
          throw error;
        }

        throw new Error("unexpected command");
      }
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/base/1/2/3.png/info" });
    assert.equal(response.statusCode, 200);

    const payload = JSON.parse(response.body) as {
      cached: boolean;
      map: string;
      tilePath: string;
      bucket: string;
      objectKey: string;
      originUrl: string;
      cacheTtlMs: number;
      stale: boolean;
      ageMs: null;
      expiresAt: null;
    };

    assert.equal(payload.cached, false);
    assert.equal(payload.map, "base");
    assert.equal(payload.tilePath, "1/2/3.png");
    assert.equal(payload.bucket, "tiles");
    assert.equal(payload.objectKey, "base/1/2/3.png");
    assert.equal(payload.originUrl, "https://tile.openstreetmap.org/1/2/3.png");
    assert.equal(payload.cacheTtlMs, 60000);
    assert.equal(payload.stale, false);
    assert.equal(payload.ageMs, null);
    assert.equal(payload.expiresAt, null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("serves stale s3 tiles immediately and refreshes them in the background", async () => {
  const storedObjects = new Map<string, { body: Buffer; contentType: string; cacheControl: string }>([
    [
      "base/1/2/3.png",
      {
        body: Buffer.from("old-tile"),
        contentType: "image/png",
        cacheControl: "public, max-age=60"
      }
    ]
  ]);
  let fetchCount = 0;
  const app = createApp({
    config: createConfig({ CACHE_TTL_MS: "60000" }),
    nowFn: () => new Date("2026-04-30T12:02:00.000Z").getTime(),
    s3Client: {
      async send(command) {
        if (command instanceof GetObjectCommand) {
          const stored = storedObjects.get(command.input.Key as string);

          if (!stored) {
            const error = new Error("missing");
            Object.assign(error, {
              name: "NoSuchKey",
              $metadata: { httpStatusCode: 404 }
            });
            throw error;
          }

          return {
            Body: Readable.from([stored.body]),
            ContentType: stored.contentType,
            CacheControl: stored.cacheControl,
            LastModified: new Date("2026-04-30T12:00:00.000Z")
          };
        }

        if (command instanceof PutObjectCommand) {
          storedObjects.set(command.input.Key as string, {
            body: Buffer.from(command.input.Body as Buffer),
            contentType: command.input.ContentType as string,
            cacheControl: command.input.CacheControl as string
          });
          return {};
        }

        throw new Error("unexpected command");
      }
    },
    fetchFn: async (input) => {
      fetchCount += 1;
      assert.equal(input, "https://tile.openstreetmap.org/1/2/3.png");
      return new Response(Buffer.from("new-tile"), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=120"
        }
      });
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/base/1/2/3.png" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "old-tile");
    assert.equal(response.headers["x-cache"], "STALE");
    assert.equal(fetchCount, 1);
    await waitFor(() => {
      assert.equal(storedObjects.get("base/1/2/3.png")?.body.toString("utf8"), "new-tile");
      assert.equal(storedObjects.get("base/1/2/3.png")?.cacheControl, "public, max-age=120");
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("refreshes stale s3 metadata even when the origin body hash matches", async () => {
  const storedObjects = new Map<string, { body: Buffer; contentType: string; cacheControl: string }>([
    [
      "base/1/2/3.png",
      {
        body: Buffer.from("same-tile"),
        contentType: "image/png",
        cacheControl: "public, max-age=60"
      }
    ]
  ]);
  let fetchCount = 0;
  let putCount = 0;
  const app = createApp({
    config: createConfig({ CACHE_TTL_MS: "60000" }),
    nowFn: () => new Date("2026-04-30T12:02:00.000Z").getTime(),
    s3Client: {
      async send(command) {
        if (command instanceof GetObjectCommand) {
          const stored = storedObjects.get(command.input.Key as string);

          if (!stored) {
            const error = new Error("missing");
            Object.assign(error, {
              name: "NoSuchKey",
              $metadata: { httpStatusCode: 404 }
            });
            throw error;
          }

          return {
            Body: Readable.from([stored.body]),
            ContentType: stored.contentType,
            CacheControl: stored.cacheControl,
            LastModified: new Date("2026-04-30T12:00:00.000Z")
          };
        }

        if (command instanceof PutObjectCommand) {
          putCount += 1;
          storedObjects.set(command.input.Key as string, {
            body: Buffer.from(command.input.Body as Buffer),
            contentType: command.input.ContentType as string,
            cacheControl: command.input.CacheControl as string
          });
          return {};
        }

        throw new Error("unexpected command");
      }
    },
    fetchFn: async (input) => {
      fetchCount += 1;
      assert.equal(input, "https://tile.openstreetmap.org/1/2/3.png");
      return new Response(Buffer.from("same-tile"), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=120"
        }
      });
    }
  });

  const { server, port } = await createServer(app);

  try {
    const response = await request({ port, path: "/tiles/base/1/2/3.png" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "same-tile");
    assert.equal(response.headers["x-cache"], "STALE");
    assert.equal(fetchCount, 1);
    await waitFor(() => {
      assert.equal(putCount, 1);
      assert.equal(storedObjects.get("base/1/2/3.png")?.body.toString("utf8"), "same-tile");
      assert.equal(storedObjects.get("base/1/2/3.png")?.cacheControl, "public, max-age=120");
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
