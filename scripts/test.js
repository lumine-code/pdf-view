const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const packageRoot = path.resolve(__dirname, "..");
const source = process.env.LUMINE_RESOURCE_PATH || path.resolve(packageRoot, "..", "lumine");
const electron = require(path.join(source, "node_modules", "electron"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-view-test-"));
const env = {
  ...process.env,
  LUMINE_HOME: home,
  LUMINE_RESOURCE_PATH: source,
  LUMINE_JASMINE_REPORTER: "list",
};
delete env.CI;
delete env.ELECTRON_RUN_AS_NODE;
const targets = process.argv.slice(2);
const child = spawn(
  electron,
  [
    "--no-sandbox",
    "--enable-logging",
    source,
    "-f",
    "--dev",
    "--test",
    ...(targets.length
      ? targets.map((target) => path.resolve(target))
      : [path.join(packageRoot, "spec")]),
  ],
  {
    cwd: source,
    windowsHide: true,
    env,
    stdio: "inherit",
  },
);
child.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on("close", (code) => {
  process.exitCode = code ?? 1;
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    console.warn(error);
  }
});
