import pkg from "@root/package.json";
import ConfigError from "./config-error";
import type { Config, OptionDef } from "./config";
import { ExitRequestError, OPTIONS, buildConfig, defaultValue } from "./config";

type KumiCommand = "run" | "render" | "doctor";

type CliInvocation =
  | { command: "run"; config: Config }
  | { command: "doctor"; config: Config }
  | { command: "render"; config: Config; page: string; out: string | undefined };

const COMMAND_HELP: Record<KumiCommand, string> = {
  doctor: "Check the repository, config, git remote and port",
  render: "Render one markdown page to standalone HTML",
  run: "Start the docs server (default)",
};
const COMMAND_ORDER: KumiCommand[] = ["run", "render", "doctor"];

const isCommand = (value: string): value is KumiCommand =>
  value === "run" || value === "render" || value === "doctor";

function fatal(message: string): never {
  throw new ConfigError(message);
}

const ALL_KEYS = new Set<keyof Config>(OPTIONS.map((opt) => opt.key));
const REPO_ONLY_KEYS = new Set<keyof Config>(["repoPath"]);

const FLAG_COLUMN_WIDTH = 26;

function formatOptionLine(opt: OptionDef): string {
  const flagStr = opt.flags.join(", ").padEnd(FLAG_COLUMN_WIDTH);
  const rawDefault = defaultValue(opt);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rateLimit = rawDefault as { count: number; windowMs: number };
  const defaultStr =
    typeof rawDefault === "object"
      ? `${String(rateLimit.count)}/${String(rateLimit.windowMs)}`
      : String(rawDefault);
  return `  ${flagStr} ${opt.description} (default: ${defaultStr}, env: ${opt.env})`;
}

function printGeneralHelp(): void {
  const lines = [
    `kumidocs v${pkg.version}: ${pkg.description}`,
    "",
    "Usage:",
    "  bunx kumidocs [command] [options]",
    "",
    "Commands:",
  ];
  for (const name of COMMAND_ORDER) {
    lines.push(`  ${name.padEnd(9)} ${COMMAND_HELP[name]}`);
  }
  lines.push("", "Options:");
  for (const opt of OPTIONS) {
    lines.push(formatOptionLine(opt));
  }
  lines.push(
    "  -h, --help                 Show this help",
    "  -v, --version              Show version",
    "",
    "Run 'bunx kumidocs <command> --help' for command options.",
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printRenderHelp(): void {
  const repo = OPTIONS.find((opt) => opt.key === "repoPath");
  const lines = [
    `kumidocs v${pkg.version}: ${pkg.description}`,
    "",
    "Usage:",
    "  bunx kumidocs render <page> [options]",
    "",
    "Arguments:",
    "  page                       Repo-relative markdown path (the .md suffix is optional)",
    "",
    "Options:",
  ];
  if (repo !== undefined) {
    lines.push(formatOptionLine(repo));
  }
  lines.push(
    `  ${"-o, --out <file>".padEnd(FLAG_COLUMN_WIDTH)} Write HTML to a file instead of stdout`,
    "  -h, --help                 Show this help",
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printDoctorHelp(): void {
  const repo = OPTIONS.find((opt) => opt.key === "repoPath");
  const lines = [
    `kumidocs v${pkg.version}: ${pkg.description}`,
    "",
    "Usage:",
    "  bunx kumidocs doctor [options]",
    "",
    "Options:",
  ];
  if (repo !== undefined) {
    lines.push(formatOptionLine(repo));
  }
  lines.push("  -h, --help                 Show this help");
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printHelp(command: KumiCommand): void {
  if (command === "render") {
    printRenderHelp();
    return;
  }
  if (command === "doctor") {
    printDoctorHelp();
    return;
  }
  printGeneralHelp();
}

const readOptionValue = (args: string[], index: number, flag: string): string => {
  const raw = args[index + 1];
  if (raw === undefined || raw === "") {
    fatal(`${flag} requires a value.`);
  }
  return raw;
};

function parseArgs(args: string[], command: KumiCommand): CliInvocation {
  const allowedKeys = command === "run" ? ALL_KEYS : REPO_ONLY_KEYS;
  const overrides: Partial<Config> = {};
  let page: string | undefined;
  let out: string | undefined;

  for (let argIdx = 0; argIdx < args.length; argIdx += 1) {
    const arg = args[argIdx] ?? "";
    if (arg === "") {
      continue;
    }

    if (command === "render" && (arg === "-o" || arg === "--out")) {
      out = readOptionValue(args, argIdx, arg);
      argIdx += 1;
      continue;
    }

    const opt = OPTIONS.find((option) => option.flags.includes(arg));
    if (opt) {
      if (!allowedKeys.has(opt.key)) {
        fatal(
          `Unknown option for ${command}: ${arg}. Run 'bunx kumidocs ${command} --help' for options.`,
        );
      }
      if (opt.needsValue === false) {
        // Boolean flags: presence alone sets the value to true
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        (overrides as Record<keyof Config, Config[keyof Config]>)[opt.key] =
          true as Config[keyof Config];
      } else {
        const raw = readOptionValue(args, argIdx, String(opt.flags.at(0)));
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        (overrides as Record<keyof Config, Config[keyof Config]>)[opt.key] = opt.coerce(raw);
        argIdx += 1;
      }
      continue;
    }

    if (arg.startsWith("-")) {
      // A typo like --read-only must not silently start a writable server.
      fatal(`Unknown option: ${arg}. Run with --help to see all options.`);
    }

    if (command === "render" && page === undefined) {
      page = arg;
      continue;
    }
    if (command === "render") {
      fatal(`Unexpected argument: ${arg}. render takes one page path.`);
    }
    if (command === "run") {
      fatal(`Unexpected argument: ${arg}. The repository is set with --repo.`);
    }
    fatal(`Unexpected argument: ${arg}. doctor takes no arguments.`);
  }

  // render only needs the repo; doctor also checks the configured port and
  // readonly mode, so it reads the full environment.
  const envKeys = command === "render" ? REPO_ONLY_KEYS : undefined;
  const config = buildConfig(overrides, envKeys);

  if (command === "render") {
    if (page === undefined || page === "") {
      fatal("render needs a page path. Usage: bunx kumidocs render <page>");
    }
    return { command, config, out, page };
  }
  return { command, config };
}

/**
 * Parse process.argv into a command and its config.
 *
 * The first positional argument is the command. Run is the default, so
 * `kumidocs --repo /srv/docs` starts the server without a verb.
 */
function loadCli(argv: string[] = process.argv.slice(2)): CliInvocation {
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${pkg.version}\n`);
    throw new ExitRequestError(0);
  }

  let command: KumiCommand = "run";
  let rest = argv;
  const first = argv[0];
  if (first !== undefined && !first.startsWith("-")) {
    if (!isCommand(first)) {
      fatal(
        `Unknown command: ${first}. Expected run, render or doctor. The repository is set with --repo.`,
      );
    }
    command = first;
    rest = argv.slice(1);
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    printHelp(command);
    throw new ExitRequestError(0);
  }

  return parseArgs(rest, command);
}

export type { CliInvocation, KumiCommand };
export { loadCli };
