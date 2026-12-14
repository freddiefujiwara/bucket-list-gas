const fs = require("fs");
const path = require("path");

const READ_MODEL_IMPORT = /^import[ \t]+\{[^}]*\}[ \t]+from[ \t]+"\.\/bucketListReadModel\.js";[ \t]*$/m;
const stripExports = (source) => source
  .replace(/^export\s+/gm, "")
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, "");

const build = ({
  rootDir = process.cwd(),
  fsModule = fs,
  pathModule = path,
} = {}) => {
  const srcDir = pathModule.join(rootDir, "src");
  const srcPath = pathModule.join(srcDir, "Code.js");
  const appsscriptPath = pathModule.join(rootDir, "appsscript.json");
  const distDir = pathModule.join(rootDir, "dist");
  const distPath = pathModule.join(distDir, "Code.gs");
  const distManifestPath = pathModule.join(distDir, "appsscript.json");

  fsModule.mkdirSync(distDir, { recursive: true });
  const source = fsModule.readFileSync(srcPath, "utf8");
  // GAS runs a classic script. Keep the dependency first because its
  // parsers and header maps are initialized at module load.
  const compiled = READ_MODEL_IMPORT.test(source)
    ? [
        fsModule.readFileSync(pathModule.join(srcDir, "bucketListReadModel.js"), "utf8"),
        source.replace(READ_MODEL_IMPORT, ""),
      ].map(stripExports).join("\n")
    : stripExports(source);
  fsModule.writeFileSync(distPath, compiled);
  fsModule.copyFileSync(appsscriptPath, distManifestPath);
};

const runIfMain = ({ main = require.main, current = module, buildFn = build } = {}) => {
  if (main === current) {
    buildFn();
    return true;
  }
  return false;
};

runIfMain();

module.exports = { build, runIfMain };
