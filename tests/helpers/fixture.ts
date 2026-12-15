import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };

export function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.join(" ")}: ${stderr.toString() || error.message}`));
      else resolve(stdout.toString());
    });
  });
}

export async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
}

export async function write(root: string, rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  // Private workspace/config ancestors even on developer machines with a group-writable umask.
  await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
  await fs.writeFile(abs, content, "utf8");
}

export async function read(root: string, rel: string): Promise<string> {
  return fs.readFile(path.join(root, rel), "utf8");
}

/**
 * Model repo's separate Git directories and working trees. Each project links its .git entry
 * to .repo/projects/<project>.git using a relative path based on its nesting depth.
 * The manifest in .repo/project.list names the worktrees relative to the workspace root.
 */
export async function makeRepoWorkspace(projects = ["app/core", "app/tools"]): Promise<{ root: string; projects: string[] }> {
  const root = await tmpDir("wsfp-repo");
  await fs.mkdir(path.join(root, ".repo", "projects"), { recursive: true });
  for (const proj of projects) {
    const gitDir = path.join(root, ".repo", "projects", `${proj}.git`);
    await fs.mkdir(gitDir, { recursive: true });
    await git(root, "init", "--bare", "-q", gitDir);
    await git(root, "--git-dir", gitDir, "config", "--unset", "core.bare");
    const work = path.join(root, proj);
    await fs.mkdir(work, { recursive: true });
    const depth = proj.split("/").length;
    await fs.symlink(`${"../".repeat(depth)}.repo/projects/${proj}.git`, path.join(work, ".git"));
    await write(work, "main.c", `int ${proj.replace(/\W/g, "_")};\n`);
    await write(work, ".gitignore", "out/\n*.o\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "init");
  }
  await fs.writeFile(path.join(root, ".repo", "project.list"), `${projects.join("\n")}\n`, "utf8");
  await write(root, "Readme.txt", "workspace\n");
  return { root, projects };
}

export async function makePlainGit(): Promise<{ root: string }> {
  const root = await tmpDir("wsfp-git");
  await git(root, "init", "-q");
  await write(root, "a.c", "int a;\n");
  await write(root, ".gitignore", "out/\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", "init");
  return { root };
}

export async function makeNonGit(): Promise<{ root: string }> {
  const root = await tmpDir("wsfp-nogit");
  await write(root, "readme.txt", "x\n");
  return { root };
}
