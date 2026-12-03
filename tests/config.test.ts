import { afterEach, describe, expect, it } from "bun:test";
import ConfigError from "@/server/config-error";
import { loadCli } from "@/server/cli";

const originalArgv = process.argv;

const withArgs = (...args: string[]): ReturnType<typeof loadCli> => {
  process.argv = ["bun", "index.ts", ...args];
  return loadCli();
};

const renderInvocation = (
  ...args: string[]
): Extract<ReturnType<typeof loadCli>, { command: "render" }> => {
  const cli = withArgs(...args);
  if (cli.command !== "render") {
    throw new Error(`Expected render, got ${cli.command}`);
  }
  return cli;
};

afterEach(() => {
  process.argv = originalArgv;
});

describe("command-line arguments", () => {
  it("defaults to the run command", () => {
    const cli = withArgs("--repo", "/tmp/repo", "--readonly", "--port", "6001");
    expect(cli.command).toBe("run");
    expect(cli.config.repoPath).toBe("/tmp/repo");
    expect(cli.config.readonly).toBe(true);
    expect(cli.config.port).toBe(6001);
  });

  it("rejects a repository passed positionally", () => {
    expect(() => withArgs("/tmp/repo")).toThrow(ConfigError);
    expect(() => withArgs("/tmp/repo")).toThrow("Unknown command: /tmp/repo");
  });

  it("rejects a second positional argument", () => {
    expect(() => withArgs("run", "/tmp/a", "/tmp/b")).toThrow(
      "Unexpected argument: /tmp/a. The repository is set with --repo.",
    );
  });

  it("parses render with a page and an output file", () => {
    const cli = renderInvocation("render", "docs/intro", "--repo", "/tmp/repo", "-o", "out.html");
    expect(cli.config.repoPath).toBe("/tmp/repo");
    expect(cli.page).toBe("docs/intro");
    expect(cli.out).toBe("out.html");
  });

  it("requires a page for render", () => {
    expect(() => withArgs("render", "--repo", "/tmp/repo")).toThrow("render needs a page path");
  });

  it("rejects server options on render", () => {
    expect(() => withArgs("render", "docs/intro", "--port", "6001")).toThrow(
      "Unknown option for render: --port",
    );
  });

  it("parses doctor", () => {
    const cli = withArgs("doctor", "--repo", "/tmp/repo");
    expect(cli.command).toBe("doctor");
    expect(cli.config.repoPath).toBe("/tmp/repo");
  });

  it("rejects a positional argument on doctor", () => {
    expect(() => withArgs("doctor", "extra")).toThrow(
      "Unexpected argument: extra. doctor takes no arguments.",
    );
  });

  it("rejects an unknown flag instead of ignoring it", () => {
    expect(() => withArgs("--read-only")).toThrow(ConfigError);
    expect(() => withArgs("--read-only")).toThrow("Unknown option: --read-only");
  });

  it("rejects an invalid value", () => {
    expect(() => withArgs("--port", "abc")).toThrow(ConfigError);
  });

  it("accepts a listen address", () => {
    const cli = withArgs("--host", "127.0.0.1");
    expect(cli.config.host).toBe("127.0.0.1");
  });

  it("listens on every interface by default", () => {
    expect(withArgs().config.host).toBe("0.0.0.0");
  });

  it("rejects a URL passed as a listen address", () => {
    expect(() => withArgs("--host", "http://127.0.0.1")).toThrow(ConfigError);
    expect(() => withArgs("--host", "")).toThrow(ConfigError);
  });
});
