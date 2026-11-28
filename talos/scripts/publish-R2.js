import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { execFileSync } from "node:child_process";
import { Upload } from "@aws-sdk/lib-storage";
import fs from "fs-extra";
import https from "node:https";
import path from "path";
import { calculateFileMd5, getCacheControl, needsCacheControlCheck, prepareUploadPayload } from "./lib/cdn-object-policy.mjs";
import { getDeployChannel, resolveDeployPrefix } from "./release-channel.js";
import { buildClipIndex, normalizeObjectKey, toPrefixedObjectKey } from "./tile-index.js";

const distDir = path.resolve(process.cwd(), process.env.DIST_DIR || "dist/r2");
const appPath = process.env.PUBLISH_APP_PATH || '';
if (appPath && !['intel', 'me'].includes(appPath)) throw new Error('Invalid PUBLISH_APP_PATH');
const publishStartedAt = Date.now();

// Read R2 specific config: config/config.r2.json
// sample expected config file:
// {
//   "web": {
//     "build": {
//       "cdn": "https://cdn.example.org",
//       "r2": {
//         "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
//         "bucket": "your-bucket",
//         "region": "auto",
//         "prefix": "/atlos-org",
//         "accessKeyId": "...",
//         "accessKeySecret": "..."
//       }
//     }
//   }
// }
const config = JSON.parse(fs.readFileSync("./config/config.r2.json", "utf-8"));
const { endpoint, bucket, region, prefix: basePrefix, accessKeyId, accessKeySecret } =
  config.web.build.r2;
const deployChannel = getDeployChannel();
const { prefix, source: prefixSource } = resolveDeployPrefix({
  basePrefix,
  channel: deployChannel,
  target: "r2",
  deployChannels: config?.web?.build?.deployChannels,
});
const requestedConcurrency = Number.parseInt(process.env.R2_UPLOAD_CONCURRENCY || "96", 10);
const concurrency = Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
  ? requestedConcurrency
  : 96;
const requestedMaxSockets = Number.parseInt(process.env.R2_MAX_SOCKETS || "", 10);
const maxSockets = Number.isFinite(requestedMaxSockets) && requestedMaxSockets > 0
  ? requestedMaxSockets
  : concurrency;

console.log(
  `[publish-R2] channel=${deployChannel} prefix=${prefix || "/"} source=${prefixSource}`
);
console.log(`[publish-R2] distDir=${path.relative(process.cwd(), distDir) || "."}`);

const client = new S3Client({
  region: region || "auto",
  endpoint,
  forcePathStyle: true, // R2 recommends path-style access
  credentials: {
    accessKeyId,
    secretAccessKey: accessKeySecret,
  },
  requestHandler: new NodeHttpHandler({
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets }),
  }),
});

function getAllFiles(dirPath, arrayOfFiles) {
  const files = fs.readdirSync(dirPath);

  arrayOfFiles = arrayOfFiles || [];

  files.forEach(function (file) {
    if (file === ".DS_Store") return;
    if (fs.statSync(path.join(dirPath, file)).isDirectory()) {
      arrayOfFiles = getAllFiles(path.join(dirPath, file), arrayOfFiles);
    } else {
      const relativePath = path.relative(distDir, path.join(dirPath, file));
      arrayOfFiles.push(relativePath);
    }
  });

  return arrayOfFiles;
}

const remoteObjectListPromiseMap = new Map();

const fetchRemoteObjects = async (prefixToList) => {
  const objects = [];
  let continuationToken;

  do {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefixToList,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      })
    );

    for (const item of response.Contents ?? []) {
      if (item.Key) {
        objects.push({
          key: item.Key,
          lastModified: item.LastModified,
          etag: String(item.ETag ?? "").replace(/^"|"$/g, "").toLowerCase(),
          size: item.Size ?? 0,
        });
      }
    }

    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  return objects;
};

const listRemoteObjects = (prefixToList) => {
  if (!remoteObjectListPromiseMap.has(prefixToList)) {
    remoteObjectListPromiseMap.set(prefixToList, fetchRemoteObjects(prefixToList));
  }
  return remoteObjectListPromiseMap.get(prefixToList);
};

const listRemoteObjectKeys = async (prefixToList) =>
  (await listRemoteObjects(prefixToList)).map((object) => object.key);

const deleteRemoteObjectKeys = async (keys) => {
  if (!keys.length) return;

  const chunkSize = 1000;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: chunk.map((Key) => ({ Key })),
          Quiet: true,
        },
      })
    );
  }
};

// Keep search docs on single PUT so the remote ETag stays comparable to local MD5.
const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
const MAX_RETRIES = 3;
const verboseSkips = process.env.PUBLISH_VERBOSE_SKIPS === "1";
const shouldUploadSeoPointAliases = process.env.SEO_UPLOAD_POINT_ALIASES === "1";
const seoPointAliasConcurrency = Number.parseInt(process.env.SEO_POINT_ALIAS_CONCURRENCY || "150", 10);
const uploadProfile = process.env.R2_UPLOAD_PROFILE === "resources" ? "resources" : "full";
const resourceUploadPrefixes = ["assets/", "files/", "search/", "clips/", "satellite/", "layer/regions/", "layer/dial/"];
const seoPointTarget = "r2";
const targetSeoPointPrefix = `seo/points/${seoPointTarget}/`;
const targetSeoPointHtmlPattern = new RegExp(`^${targetSeoPointPrefix}[0-9a-zA-Z]{7}\\.html$`);
const assetPruneRetentionDaysRaw = Number.parseInt(process.env.ASSET_PRUNE_RETENTION_DAYS || "14", 10);
const assetPruneRetentionDays = Number.isFinite(assetPruneRetentionDaysRaw)
  ? Math.max(0, assetPruneRetentionDaysRaw)
  : 14;
const assetPruneRetentionMs = assetPruneRetentionDays * 24 * 60 * 60 * 1000;

console.log(`[publish-R2] uploadProfile=${uploadProfile}`);
console.log(`[publish-R2] assetPruneRetentionDays=${assetPruneRetentionDays}`);

const shouldUploadLocalFile = (relativePath) => {
  const normalizedPath = relativePath.replace(/\\/g, "/");
  if (appPath) return normalizedPath.startsWith(`${appPath}/`);
  if (normalizedPath.startsWith("seo/points/") && !normalizedPath.startsWith(targetSeoPointPrefix)) {
    return false;
  }
  if (uploadProfile === "full") return true;
  return resourceUploadPrefixes.some((prefix) => normalizedPath.startsWith(prefix));
};

const normalizeEtag = (etag) =>
  String(etag ?? "").replace(/^"|"$/g, "").toLowerCase();

const getRemoteObjectInfo = async (objectKey) => {
  try {
    const result = await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: objectKey,
      })
    );
    return {
      etag: normalizeEtag(result.ETag),
      size: result.ContentLength ?? 0,
      cacheControl: result.CacheControl,
    };
  } catch (e) {
    const status = e?.$metadata?.httpStatusCode;
    if (status === 404 || e?.name === "NotFound" || e?.Code === "NoSuchKey") {
      return null;
    }
    throw e;
  }
};

const shouldSkipUpload = async (
  relativePath,
  objectKey,
  localPath,
  payload,
  remoteObjectInfoIndex,
) => {
  const remote = remoteObjectInfoIndex
    ? remoteObjectInfoIndex.get(normalizeObjectKey(objectKey)) ?? null
    : await getRemoteObjectInfo(objectKey);

  if (!remote) return false;

  if (remote.size !== payload.size) {
    console.log(
      `${relativePath} changed, uploading (remote size=${remote.size}; local size=${payload.size})`
    );
    return false;
  }

  const localEtag = payload.md5 ?? await calculateFileMd5(localPath);

  if (remote.etag === localEtag) {
    if (needsCacheControlCheck(relativePath)) {
      const metadata = remoteObjectInfoIndex ? await getRemoteObjectInfo(objectKey) : remote;
      if (metadata?.etag !== localEtag || metadata.cacheControl !== getCacheControl(relativePath)) {
        console.log(`${relativePath} changed, uploading (object metadata differs)`);
        return false;
      }
    }
    if (verboseSkips) console.log(`${relativePath} skipped (same ETag ${localEtag})`);
    return true;
  }

  console.log(
    `${relativePath} changed, uploading (remote size=${remote.size}, etag=${remote.etag || "-"}; local size=${payload.size}, etag=${localEtag})`
  );
  return false;
};

const upload = async (relativePath, retryCount = 0, remoteObjectInfoIndex) => {
  // Normalize path separators to forward slashes
  const normalizedPath = relativePath.replace(/\\/g, '/');
  // Remove leading slash from prefix to avoid double slashes
  const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const objectKey = cleanPrefix ? `${cleanPrefix}/${normalizedPath}` : normalizedPath;
  const localPath = path.resolve(distDir, relativePath);

  try {
    const payload = await prepareUploadPayload(relativePath, localPath, fs.statSync(localPath).size);

    if (await shouldSkipUpload(
      relativePath,
      objectKey,
      localPath,
      payload,
      remoteObjectInfoIndex,
    )) {
      return;
    }

    const params = {
      Bucket: bucket,
      Key: objectKey,
      Body: payload.compressed ? payload.body : fs.createReadStream(localPath),
      ContentType: payload.contentType,
      ContentEncoding: payload.contentEncoding,
      CacheControl: getCacheControl(relativePath),
    };

    if (payload.size > MULTIPART_THRESHOLD) {
      const upload = new Upload({
        client,
        params,
        leavePartsOnError: false,
      });

      await upload.done();
      console.log(
        `${relativePath} uploaded (multipart, ${(payload.size / 1024 / 1024).toFixed(2)}MB, ${payload.contentType})`
      );
    } else {
      await client.send(new PutObjectCommand(params));
      console.log(
        `${relativePath} uploaded (${(payload.size / 1024).toFixed(2)}KB, ${payload.contentType})`
      );
    }
  } catch (e) {
    // Retry logic
    if (retryCount < MAX_RETRIES) {
      const waitTime = 2000 * Math.pow(2, retryCount); // 2s, 4s, 8s
      console.warn(
        `Retry ${retryCount + 1}/${MAX_RETRIES} after ${waitTime}ms: ${
          relativePath
        }`
      );
      await new Promise((r) => setTimeout(r, waitTime));
      return upload(relativePath, retryCount + 1, remoteObjectInfoIndex);
    }
    console.error(
      `Upload failed after ${MAX_RETRIES} retries: ${relativePath}`,
      e?.name || e?.code || e?.message || e
    );
    throw e;
  }
};

const uploadAlias = async (sourceRelativePath, aliasRelativePath, retryCount = 0) => {
  const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const normalizedAliasPath = aliasRelativePath.replace(/\\/g, "/");
  const objectKey = cleanPrefix ? `${cleanPrefix}/${normalizedAliasPath}` : normalizedAliasPath;
  const localPath = path.resolve(distDir, sourceRelativePath);

  try {
    const payload = await prepareUploadPayload(aliasRelativePath, localPath, fs.statSync(localPath).size);

    if (await shouldSkipUpload(aliasRelativePath, objectKey, localPath, payload)) {
      return;
    }

    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: objectKey,
      Body: fs.createReadStream(localPath),
      ContentType: payload.contentType,
      CacheControl: getCacheControl(aliasRelativePath),
    });
    await client.send(command);
    console.log(
      `${sourceRelativePath} aliased as ${aliasRelativePath} (${(payload.size / 1024).toFixed(2)}KB, ${payload.contentType})`
    );
  } catch (e) {
    if (retryCount < MAX_RETRIES) {
      const waitTime = 2000 * Math.pow(2, retryCount);
      console.warn(
        `Retry alias ${retryCount + 1}/${MAX_RETRIES} after ${waitTime}ms: ${aliasRelativePath}`
      );
      await new Promise((r) => setTimeout(r, waitTime));
      return uploadAlias(sourceRelativePath, aliasRelativePath, retryCount + 1);
    }
    console.error(
      `Alias upload failed after ${MAX_RETRIES} retries: ${aliasRelativePath}`,
      e?.name || e?.code || e?.message || e
    );
    throw e;
  }
};

const uploadSeoPointAliases = async (localFiles) => {
  const seoPointFiles = localFiles
    .map((relativePath) => relativePath.replace(/\\/g, "/"))
    .filter((relativePath) => targetSeoPointHtmlPattern.test(relativePath));

  if (!seoPointFiles.length) return;

  const workerCount = Math.max(
    1,
    Math.min(Number.isFinite(seoPointAliasConcurrency) ? seoPointAliasConcurrency : 40, seoPointFiles.length)
  );
  let cursor = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < seoPointFiles.length) {
      const relativePath = seoPointFiles[cursor++];
      const token = path.basename(relativePath, ".html");
      await uploadAlias(relativePath, `${token}/index.html`);
    }
  });

  await Promise.all(workers);
};

const getRemoteListRelativePrefix = (relativePath) => {
  const segments = relativePath.replace(/\\/g, "/").split("/");
  if (segments.length < 2) return null;
  const depth = segments[0] === "seo" && segments[1] === "points" ? 3 : 1;
  return `${segments.slice(0, depth).join("/")}/`;
};

const buildRemoteObjectInfoIndex = async (localFiles) => {
  const startedAt = Date.now();
  const relativePrefixes = new Set(
    localFiles.map(getRemoteListRelativePrefix).filter(Boolean),
  );
  const objectGroups = await Promise.all(
    [...relativePrefixes].map((relativePrefix) =>
      listRemoteObjects(toPrefixedObjectKey(prefix, relativePrefix))
    ),
  );
  const index = new Map();
  objectGroups.flat().forEach((object) => {
    index.set(normalizeObjectKey(object.key), object);
  });
  console.log(
    `[publish-R2] loaded ${index.size} remote object records from ${relativePrefixes.size} prefixes in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
  );
  return index;
};

const reconcileClipObjects = async (expectedClipFiles, source = 'clips') => {
  const clipPrefix = toPrefixedObjectKey(prefix, `${source}/`);
  const remoteClipKeys = await listRemoteObjectKeys(clipPrefix);

  const expectedSet = new Set(
    expectedClipFiles.map((relativePath) => toPrefixedObjectKey(prefix, relativePath))
  );

  const staleKeys = remoteClipKeys.filter((key) => !expectedSet.has(normalizeObjectKey(key)));

  if (!staleKeys.length) {
    console.log(`[publish-R2] ${source} directory already consistent with index.`);
    return;
  }

  await deleteRemoteObjectKeys(staleKeys);
  console.log(`[publish-R2] deleted ${staleKeys.length} stale ${source} objects.`);
};

const reconcileAssetObjects = async (localFiles) => {
  if (appPath) return;
  if (uploadProfile !== "full") {
    console.log("[publish-R2] assets reconciliation skipped for resources upload profile.");
    return;
  }

  if (!(await fs.pathExists(path.resolve(distDir, "assets")))) {
    console.log("[publish-R2] assets directory skipped: assets does not exist in dist.");
    return;
  }

  const assetPrefix = toPrefixedObjectKey(prefix, "assets/");
  const remoteAssetObjects = await listRemoteObjects(assetPrefix);

  const expectedSet = new Set(
    localFiles
      .filter((relativePath) => relativePath.replace(/\\/g, "/").startsWith("assets/"))
      .map((relativePath) => toPrefixedObjectKey(prefix, relativePath))
  );

  const staleObjects = remoteAssetObjects.filter((object) => !/(?:^|\/)assets\/fonts\/shards\//.test(normalizeObjectKey(object.key)) && !expectedSet.has(normalizeObjectKey(object.key)));

  if (!staleObjects.length) {
    console.log("[publish-R2] assets directory already consistent with local dist.");
    return;
  }

  const cutoffMs = Date.now() - assetPruneRetentionMs;
  const staleKeysToDelete = staleObjects
    .filter((object) => {
      if (assetPruneRetentionMs === 0) return true;
      const lastModifiedMs = new Date(object.lastModified).getTime();
      return Number.isFinite(lastModifiedMs) && lastModifiedMs <= cutoffMs;
    })
    .map((object) => object.key);

  if (!staleKeysToDelete.length) {
    console.log(
      `[publish-R2] retained ${staleObjects.length} stale assets younger than ${assetPruneRetentionDays} days.`
    );
    return;
  }

  await deleteRemoteObjectKeys(staleKeysToDelete);
  console.log(
    `[publish-R2] deleted ${staleKeysToDelete.length} stale assets objects, retained ${staleObjects.length - staleKeysToDelete.length}.`
  );
};

const uploadExternalSeoOgImages = async () => {
  if (process.env.SEO_SKIP_OG_UPLOAD === "1") {
    console.log("[publish-R2] SEO OG image upload skipped by SEO_SKIP_OG_UPLOAD=1.");
    return;
  }

  const seoOgDir = path.resolve(process.cwd(), process.env.SEO_OG_OUTPUT_DIR || "../seo-og/r2");
  if (!(await fs.pathExists(seoOgDir))) {
    console.log("[publish-R2] SEO OG image upload skipped: external image directory does not exist.");
    return;
  }

  execFileSync("node", ["./scripts/publish-seo-og-R2.js"], {
    stdio: "inherit",
    env: { ...process.env, SEO_OG_OUTPUT_DIR: seoOgDir },
  });
};

const uploadFiles = async (files, remoteObjectInfoIndex) => {
  let cursor = 0;
  const worker = async () => {
    while (cursor < files.length) {
      const file = files[cursor++];
      await upload(file, 0, remoteObjectInfoIndex);
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, files.length); i++) workers.push(worker());
  await Promise.all(workers);
};

const run = async () => {
  const tileIndexes = [];
  if (!appPath) {
    for (const source of ['clips', 'satellite']) {
      const index = await buildClipIndex({ distDir, source });
      tileIndexes.push({ source, index });
      console.log(`[tiles] ${source}: ${index.generated ? `${index.tileFileCount} files indexed` : index.reason}`);
    }
  }

  const localFiles = getAllFiles(distDir).filter(shouldUploadLocalFile);
  if (uploadProfile === "resources") {
    console.log(`[publish-R2] resources profile selected; uploading ${localFiles.length} resource files from dist.`);
  }
  const htmlFiles = localFiles.filter((file) => file.replace(/\\/g, "/").endsWith(".html"));
  const shellFiles = htmlFiles.filter((file) => file.replace(/\\/g, "/") === "index.html");
  const documentFiles = htmlFiles.filter((file) => !shellFiles.includes(file));
  const resourceFiles = localFiles.filter((file) => !htmlFiles.includes(file));
  const remoteObjectInfoIndex = await buildRemoteObjectInfoIndex(localFiles);

  await uploadFiles(resourceFiles, remoteObjectInfoIndex);

  for (const { source, index } of tileIndexes) {
    if (index.generated) await reconcileClipObjects(index.expectedClipFiles, source);
  }

  await reconcileAssetObjects(localFiles);

  await uploadExternalSeoOgImages();

  await uploadFiles(documentFiles, remoteObjectInfoIndex);
  if (shouldUploadSeoPointAliases) {
    await uploadSeoPointAliases(localFiles);
  } else {
    console.log("[publish-R2] SEO point alias upload skipped by default for R2. Set SEO_UPLOAD_POINT_ALIASES=1 only for manual alias backfills.");
  }

  for (const shellFile of shellFiles) await upload(shellFile, 0, remoteObjectInfoIndex);
};

run()
  .then(() => {
    console.log(`All files have been uploaded to R2 in ${((Date.now() - publishStartedAt) / 1000).toFixed(1)}s.`);
  })
  .catch((err) => {
    console.error("Error uploading files to R2:", err);
    process.exitCode = 1;
});
