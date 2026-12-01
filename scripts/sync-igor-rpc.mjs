#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorRoot = join(repoRoot, "vendor", "igor");
const vendorManifestPath = join(vendorRoot, "manifest.json");
const corpusPrefix = "protocol-corpus/rpc/v1";
const bundlePath = "dist/igor.mjs";

const args = process.argv.slice(2);
const check = args.includes("--check");
const corpusOnly = args.includes("--corpus-only");
const sourceIndex = args.indexOf("--source");
const sourceRoot = sourceIndex >= 0 && args[sourceIndex + 1]
  ? resolve(args[sourceIndex + 1])
  : process.env.IGOR_SOURCE_ROOT
    ? resolve(process.env.IGOR_SOURCE_ROOT)
    : undefined;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function git(source, gitArgs, encoding = "utf8") {
  return execFileSync("git", ["-C", source, ...gitArgs], {
    encoding,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function committedFile(source, revision, path) {
  return git(source, ["show", `${revision}:${path}`], null);
}

function committedFileExists(source, revision, path) {
  try {
    git(source, ["cat-file", "-e", `${revision}:${path}`]);
    return true;
  } catch {
    return false;
  }
}

function safeArtifactPath(path) {
  return typeof path === "string"
    && path.length > 0
    && !path.startsWith("/")
    && !path.startsWith("\\")
    && !path.split(/[\\/]/).includes("..")
    && /^[A-Za-z0-9._/-]+$/.test(path);
}

function corpusFiles(source, revision) {
  const manifestBuffer = committedFile(
    source,
    revision,
    `${corpusPrefix}/manifest.json`,
  );
  const manifest = JSON.parse(manifestBuffer.toString("utf8"));
  if (!Array.isArray(manifest.schemas) || !Array.isArray(manifest.fixtures)) {
    throw new Error("Committed Igor RPC manifest must list schemas and fixtures.");
  }
  const relative = [
    "manifest.json",
    ...manifest.schemas,
    ...manifest.fixtures,
  ];
  if (!relative.every(safeArtifactPath)) {
    throw new Error("Committed Igor RPC manifest contains an unsafe artifact path.");
  }
  return {
    manifest,
    files: Object.fromEntries(relative.map((path) => {
      const sourcePath = `${corpusPrefix}/${path}`;
      return [sourcePath, committedFile(source, revision, sourcePath)];
    })),
  };
}

function writeVendoredFile(path, bytes) {
  if (!safeArtifactPath(path)) throw new Error(`Unsafe vendored Igor artifact path: ${path}`);
  const destination = join(vendorRoot, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
}

function verifyVendored(manifest) {
  for (const [path, expected] of Object.entries(manifest.files)) {
    if (!safeArtifactPath(path) || typeof expected !== "string") {
      throw new Error(`Invalid vendored Igor receipt: ${path}`);
    }
    const vendoredPath = join(vendorRoot, path);
    if (!existsSync(vendoredPath)) throw new Error(`Missing vendored Igor artifact: ${path}`);
    const actual = sha256(readFileSync(vendoredPath));
    if (actual !== expected) {
      throw new Error(`Vendored Igor artifact drifted: ${path} (${actual} != ${expected})`);
    }
  }
  if (manifest.bundle.state !== "ready") {
    if (!corpusOnly) {
      throw new Error(
        `Pinned Igor revision ${manifest.igor_revision} has no committed dependency-complete ${bundlePath}. `
        + "U5 must publish it before the real-process gate can pass.",
      );
    }
    process.stdout.write(
      `SKIP Igor bundle: revision ${manifest.igor_revision} has no committed ${bundlePath}; corpus check remains authoritative.\n`,
    );
  } else {
    const vendoredBundle = join(vendorRoot, "igor.mjs");
    if (!existsSync(vendoredBundle)
      || sha256(readFileSync(vendoredBundle)) !== manifest.bundle.sha256) {
      throw new Error("Vendored Igor bundle is missing or drifted.");
    }
  }
}

if (check) {
  if (!existsSync(vendorManifestPath)) {
    throw new Error("Vendored Igor manifest is missing; run the deterministic sync first.");
  }
  const manifest = JSON.parse(readFileSync(vendorManifestPath, "utf8"));
  verifyVendored(manifest);
  if (sourceRoot) {
    git(sourceRoot, ["cat-file", "-e", `${manifest.igor_revision}^{commit}`]);
    const source = corpusFiles(sourceRoot, manifest.igor_revision);
    if (source.manifest.schema_digest !== manifest.schema_digest
      || source.manifest.corpus_digest !== manifest.corpus_digest) {
      throw new Error("Vendored Igor digest stamp does not match its committed source revision.");
    }
    for (const [path, bytes] of Object.entries(source.files)) {
      if (sha256(bytes) !== manifest.files[path]) {
        throw new Error(`Vendored Igor source receipt drifted: ${path}`);
      }
    }
  }
  process.stdout.write(
    `Igor RPC vendor check passed: ${manifest.protocol_major} ${manifest.schema_digest} @ ${manifest.igor_revision}.\n`,
  );
  process.exit(0);
}

if (!sourceRoot) {
  throw new Error("Sync requires --source <Igor checkout> or IGOR_SOURCE_ROOT.");
}
const revision = git(sourceRoot, ["rev-parse", "HEAD"]).trim();
const source = corpusFiles(sourceRoot, revision);
const hasBundle = committedFileExists(sourceRoot, revision, bundlePath);
if (!hasBundle && !corpusOnly) {
  throw new Error(
    `Igor HEAD ${revision} does not contain committed ${bundlePath}. `
    + "Refusing to copy an ignored build or source launcher; rerun after U5 publishes the bundle, "
    + "or use --corpus-only for the fixture-bound client gate.",
  );
}

const files = {};
for (const [path, bytes] of Object.entries(source.files)) {
  writeVendoredFile(path, bytes);
  files[path] = sha256(bytes);
}
let bundle = {
  source_path: bundlePath,
  state: "missing_at_source_revision",
  sha256: null,
};
if (hasBundle) {
  const bytes = committedFile(sourceRoot, revision, bundlePath);
  writeVendoredFile("igor.mjs", bytes);
  bundle = { source_path: bundlePath, state: "ready", sha256: sha256(bytes) };
}
const vendorManifest = {
  schema: "memory-manager.igor-runtime/1",
  igor_revision: revision,
  protocol_major: source.manifest.protocol_major,
  schema_digest: source.manifest.schema_digest,
  corpus_digest: source.manifest.corpus_digest,
  files,
  bundle,
};
mkdirSync(vendorRoot, { recursive: true });
writeFileSync(vendorManifestPath, `${JSON.stringify(vendorManifest, null, 2)}\n`, "utf8");
verifyVendored(vendorManifest);
