/**
 * Installs this repository's git hooks (`pnpm install` runs it as `prepare`): a commit and a push call
 * `.githooks/pre-commit` and `.githooks/pre-push`, and nothing else does.
 *
 * `core.hooksPath` pointed into the working tree before. A branch could then bring hooks of its own,
 * a `post-checkout` say, and checking it out to read it ran them. Two files in the untracked hooks
 * directory name what may run, and when.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const MARK = "# Written by scripts/install-hooks.mjs";
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const attempt = (...args) => {
  try {
    return git(...args);
  } catch {
    return undefined;
  }
};

const top = attempt("rev-parse", "--show-toplevel");
// Unpacked outside a repository, or inside somebody else's (a git dependency under node_modules): nothing to install.
if (top !== undefined && existsSync(join(top, "scripts/install-hooks.mjs"))) {
  if (attempt("config", "--local", "core.hooksPath") === ".githooks") git("config", "--local", "--unset", "core.hooksPath");
  // One directory for the clone and all its linked worktrees.
  const hooks = join(resolve(root, git("rev-parse", "--git-common-dir")), "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const name of ["pre-commit", "pre-push"]) {
    const file = join(hooks, name);
    if (existsSync(file) && !readFileSync(file, "utf8").includes(MARK)) {
      console.warn(`${file} is a hook of your own and stays; call .githooks/${name} from it to have the checks run.`);
      continue;
    }
    // git runs both at the top of the working tree. A branch from before the hooks has none to call.
    writeFileSync(file, `#!/bin/sh\n${MARK}\n[ -x .githooks/${name} ] || exit 0\nexec .githooks/${name} "$@"\n`);
    chmodSync(file, 0o755);
  }
}
