import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");

const EXPECTED_MANIFEST_PATHS = {
  "utools/plugin.json": {
    logo: "logo.png",
    main: "index.html",
    preload: "preload.js",
  },
  "plugin.json": {
    logo: "utools/logo.png",
    main: "utools-dist/index.html",
    preload: "utools/preload.js",
  },
};

const PATH_KEYS = new Set(["logo", "main", "preload"]);

function readJson(relPath) {
  return JSON.parse(readFileSync(resolve(root, relPath), "utf8"));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function checkVersions(expectedVersion = process.env.EXPECTED_VERSION) {
  const pkg = readJson("package.json");
  const utoolsManifest = readJson("utools/plugin.json");
  const rootManifest = readJson("plugin.json");

  const expected = expectedVersion ? expectedVersion.replace(/^v/, "") : pkg.version;
  const errors = [];

  for (const [file, manifest] of [
    ["package.json", pkg],
    ["utools/plugin.json", utoolsManifest],
    ["plugin.json", rootManifest],
  ]) {
    if (manifest.version !== expected) {
      errors.push(
        `${file}: version 为 ${manifest.version ?? "未找到"}，期望 ${expected}（请将 package.json、utools/plugin.json 与 plugin.json 的 version 同步为 ${expected}）`,
      );
    }
  }

  for (const [file, manifest] of [
    ["utools/plugin.json", utoolsManifest],
    ["plugin.json", rootManifest],
  ]) {
    const expectedPaths = EXPECTED_MANIFEST_PATHS[file];
    for (const [key, expectedPath] of Object.entries(expectedPaths)) {
      if (manifest[key] !== expectedPath) {
        errors.push(
          `${file}: ${key} 为 ${JSON.stringify(manifest[key])}，期望 ${JSON.stringify(expectedPath)}（请保持各清单的目录相对路径，勿直接整文件覆盖）`,
        );
      }
    }
  }

  const sharedKeys = new Set([
    ...Object.keys(utoolsManifest),
    ...Object.keys(rootManifest),
  ]);
  for (const key of [...sharedKeys].sort()) {
    if (PATH_KEYS.has(key) || key === "version") continue;
    if (stableJson(utoolsManifest[key]) !== stableJson(rootManifest[key])) {
      errors.push(
        `plugin.json 与 utools/plugin.json 的字段 "${key}" 不一致（除 logo/main/preload 外所有插件元数据必须保持一致）`,
      );
    }
  }

  if (errors.length) {
    for (const message of errors) console.error(`✗ ${message}`);
    throw new Error(`版本或插件清单不一致（共 ${errors.length} 项）`);
  }

  return expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const version = checkVersions();
    console.log(`✓ 版本与插件清单一致: ${version}`);
  } catch {
    process.exit(1);
  }
}
