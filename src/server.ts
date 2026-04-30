import "dotenv/config";
import { S3Client } from "@aws-sdk/client-s3";
import { createApp } from "./app";
import { loadConfig } from "./config";

const config = loadConfig();

const s3Client = new S3Client({
  region: config.awsRegion,
  endpoint: config.s3Endpoint,
  forcePathStyle: config.s3ForcePathStyle
});

const app = createApp({ config, s3Client });

app.listen(config.port, () => {
  console.log(`osm proxy listening on :${config.port}`);
});
