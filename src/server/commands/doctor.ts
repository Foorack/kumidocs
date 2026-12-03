import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import type { Config } from "@/server/config";
import { spawnProcess } from "@/server/runtime";

type CheckLevel = "fail" | "info" | "ok" | "warn";

interface KumiDocsFile {
  editors?: unknown;
  pageTemplates?: unknown;
}

let failures = 0;

function report(level: CheckLevel, message: string): void {
  if (level === "fail") {
    failures += 1;
  }
  process.stdout.write(`[${level}] ${message}\n`);
}

async function isPortFree(port: number, host: string): Promise<boolean | undefined> {
  // oxlint-disable-next-line promise/avoid-new
  return new Promise((resolve) => {
    const server = createServer();
    const timer = setTimeout(() => {
      server.close();
      resolve(undefined);
    }, 1000);

    server.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    server.listen({ host, port }, () => {
      clearTimeout(timer);
      server.close(() => {
        resolve(true);
      });
    });
  });
}

async function checkConfig(repoPath: string, config: Config): Promise<void> {
  const configPath = path.join(repoPath, ".kumidocs.json");
  try {
    const raw = await readFile(configPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      report("fail", `${configPath} is not valid JSON: ${message}`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      report("fail", `${configPath} must contain a JSON object`);
      return;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const file = parsed as KumiDocsFile;
    const templateCount =
      typeof file.pageTemplates === "object" && file.pageTemplates !== null
        ? Object.keys(file.pageTemplates).length
        : 0;
    const editorCount = Array.isArray(file.editors) ? file.editors.length : 0;
    const templateLabel = templateCount === 1 ? "template" : "templates";
    const editorLabel = editorCount === 1 ? "editor" : "editors";
    report(
      "ok",
      `.kumidocs.json: ${String(templateCount)} page ${templateLabel}, ${String(editorCount)} ${editorLabel}`,
    );
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      report("warn", ".kumidocs.json is missing; the server creates it on first run");
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    report("fail", `Cannot read ${configPath}: ${message}`);
  }

  if (config.readonly) {
    report("info", "readonly mode; edits and git writes are disabled");
  }
}

async function checkWritable(repoPath: string, config: Config): Promise<void> {
  if (config.readonly) {
    return;
  }
  try {
    await access(repoPath, constants.W_OK);
    report("ok", "repository is writable");
  } catch {
    report("fail", "repository is not writable; saves will fail");
  }
}

async function checkRemote(repoPath: string): Promise<void> {
  const result = await spawnProcess("git", [
    "-C",
    repoPath,
    "config",
    "--get",
    "remote.origin.url",
  ]);
  if (result.exitCode !== 0 || result.stdout.trim() === "") {
    report("warn", 'no git remote "origin"; push and pull are disabled');
    return;
  }
  report("ok", `git remote origin: ${result.stdout.trim()}`);
}

async function runDoctor(config: Config): Promise<number> {
  failures = 0;
  process.stdout.write(`kumidocs doctor\nrepo: ${config.repoPath}\n`);

  try {
    const stats = await stat(config.repoPath);
    if (!stats.isDirectory()) {
      report("fail", "repository path is not a directory");
      return 1;
    }
    report("ok", "repository directory exists");
  } catch {
    report("fail", "repository directory does not exist");
    return 1;
  }

  const gitPath = path.join(config.repoPath, ".git");
  try {
    await access(gitPath);
    report("ok", "git repository");
  } catch {
    report("fail", "not a git repository (.git is missing)");
  }

  await checkConfig(config.repoPath, config);
  await checkWritable(config.repoPath, config);
  await checkRemote(config.repoPath);

  const portFree = await isPortFree(config.port, config.host);
  if (portFree === true) {
    report("ok", `port ${String(config.port)} is free`);
  } else if (portFree === false) {
    report("warn", `port ${String(config.port)} is already in use`);
  } else {
    report("warn", `could not check port ${String(config.port)}`);
  }

  if (failures > 0) {
    process.stdout.write(`${String(failures)} check(s) failed\n`);
    return 1;
  }
  process.stdout.write("all checks passed\n");
  return 0;
}

export default runDoctor;
