# AGENTS

KumiDocs: developer wiki/docs platform. Zero database, all content in Git. Bun + React + TypeScript.

## Replies

- Keep replies short. Give the verdict first. Three or four lines for a finished task, a review or an audit. Do not recap the plan, list every file, or say the same thing twice.
- Use the `ask_user` tool when the decision is the owner's. Offer two to four options with the recommendation first. Do not bury a choice in a long reply.

## Critical Rules

### 1. Long-Term Over Short-Term

Everything is worth changing if it is for the long-term benefit. Always prioritize what's best long-term over short-term laziness.

- **Fix root causes, not symptoms**. Tech debt compounds. Do it right the first time.
- **No "not worth fixing"**. If it improves long-term health, it is worth doing.
- **Leave it better than you found it**. Every edit should leave the codebase cleaner.

### 2. Write Like a Human

All code comments, documentation, and this file itself must read as if written by a human Staff Engineer. Clear, direct, no AI writing tics.

- **No AI typography**: Never type a Unicode dash. Use the ASCII hyphen `-` only. Check every file you write with `grep -nP '[\x{2010}-\x{2015}\x{2212}]' <file>` and fix each hit. The same goes for fancy quotes and symbols an engineer would not type.
- **Keep it simple**: Short sentences, plain language. Simple is easier to maintain.
- **Write for humans**: Read everything back before saving. If it reads like it was generated, rewrite it.
- **Comments explain why**: do not narrate what the next line does.
- **Errors are for the person reading a log at 2am**: say what failed and what to do next.
- **Do not promise what the code does not do**: if a doc or a UI string claims something the code lacks, fix the doc.

### 3. AI Safety Boundaries

| Action                                   | AI allowed?             |
| ---------------------------------------- | ----------------------- |
| `bun run dev` / `bun run build`          | Yes                     |
| `bun run lint` / `bun run typecheck`     | Yes                     |
| `bun test` / `bun run test:e2e`          | Yes                     |
| `git commit`                             | Yes                     |
| `git add -A` / `git add .`               | Never, stage by name    |
| `git push` / `git tag`                   | Ask first               |
| `docker compose up -d`                   | Yes                     |
| Edit `.env.example`                      | Yes (placeholders only) |
| Edit `.env`                              | No (secrets live here)  |
| `docker compose down` / restart prod     | Ask first               |
| `npm publish` / `bun publish`            | Never                   |
| Modify CI/CD workflows                   | Ask first               |
| Delete data (files, images, git history) | Ask first               |

A push to `main` runs `publish.yml`, which publishes to npm once the checks pass. A push is a release, so it waits for the owner.

Commit messages are the owner's history. Never add a `Co-authored-by` trailer, "Generated with", or a model name in a commit, a doc, or a comment. Run `git status --short` and stage the files you touched by name, never the whole tree.

If the user asks the AI to deploy or publish, tell them to run it themselves and approve.

### 4. No Secrets in Code

- Never commit real credentials to `.env.example`. Use placeholders only.
- Real credentials go in `.env` (gitignored).
- Never log tokens, passwords, or API keys to stdout.
- Validate configs before restarting services.

### 5. Destructive Actions

- Never delete, rename or merge a file or document the user did not ask about. If a change would remove content the user wrote, ask first.
- A form answer is not consent. A deletion needs its own yes/no question that names exactly what it removes. Never offer a deletion as one option among several.
- Kill processes by PID. Never use `pkill` or `killall`, and never stop a dev or prod server the user is running.
- Keep scratch files out of the repo. Use `/tmp` or the session workspace, and delete them when the work is done.

---

## Architecture

### Stack

| Layer     | Choice                                             | Notes                                                        |
| --------- | -------------------------------------------------- | ------------------------------------------------------------ |
| Runtime   | **Bun**                                            | Server + build + git operations                              |
| Frontend  | **React + TypeScript**                             | SPA                                                          |
| Styling   | **Tailwind + shadcn/ui + @tailwindcss/typography** | Standard shadcn components in `src/components/ui/`           |
| Icons     | **@fluentui/react-icons** + **lucide-react**       | Fluent for app chrome, lucide for SlideViewer                |
| Markdown  | **streamdown**                                     | remark/rehype -> React DOM. `rehype-harden` for sanitization |
| Search    | **MiniSearch**                                     | In-memory, full-text, fuzzy                                  |
| Real-time | **WebSocket** (Bun native)                         | Presence + live reload                                       |

### Project Layout

```
src/
  index.ts               # Entry point
  server/                # HTTP/WS server, git, auth, search, config
  components/            # React components by domain
    ui/                  # shadcn components + emoji-icon.tsx
    editor/
    layout/
    search/
    dialogs/
  hooks/                 # Custom React hooks (use-mount-effect.ts)
  lib/                   # Utilities
  pages/                 # Page-level components
  store/                 # State management
scripts/
  build.ts               # Production build
tests/                   # Unit tests (bun test)
e2e/                     # Playwright end-to-end tests (*.e2e.ts)
  support/               # Fixture repo, test server, shared helpers
docs/                    # User-facing documentation
compose.yaml             # Docker Compose (dev + prod)
SPEC.md                  # Technical spec
TASKS.md                 # Task backlog
```

### Ports

| Port | Service                         |
| ---- | ------------------------------- |
| 5864 | KumiDocs HTTP/WS server         |
| 5865 | oauth2-proxy (SSO, production)  |
| 5866 | oauth2-proxy (SSO, development) |

### Environment Variables

| Variable                    | Default               | Description                                        |
| --------------------------- | --------------------- | -------------------------------------------------- |
| `KUMIDOCS_REPO_PATH`        | `cwd`                 | Path to the git repository                         |
| `KUMIDOCS_PORT`             | `5864`                | HTTP/WS listen port                                |
| `KUMIDOCS_HOST`             | `0.0.0.0`             | Address to listen on (0.0.0.0 = every interface)   |
| `KUMIDOCS_AUTH_HEADER`      | `X-Auth-Request-User` | Header carrying the user identity (email or JWT)   |
| `KUMIDOCS_AUTO_SAVE_DELAY`  | `5000`                | Auto-save debounce in ms                           |
| `KUMIDOCS_PULL_INTERVAL`    | `60000`               | Background `git pull --rebase` interval in ms      |
| `KUMIDOCS_READONLY`         | `false`               | Prevent all file edits and git changes             |
| `KUMIDOCS_DISABLE_GRAVATAR` | `false`               | Never contact Gravatar; avatars show initials only |

Full list: `bun src/index.ts --help`. The instance name comes from `instanceName` in `.kumidocs.json`.

---

## Development

### Commands

```bash
bun run dev           # Dev server with hot reload
bun run build         # Production build
bun run start         # Run production build
bun run start -- render docs/writing  # Render one page to standalone HTML
bun run start -- doctor               # Check repo, config, git remote, port
bun run lint          # oxlint
bun run format        # oxfmt
bun run format:check  # oxfmt, fail on unformatted files (used in CI)
bun run typecheck     # tsc --noEmit (TypeScript 7 native compiler, no emit)
bun test              # Unit tests
bun run test:e2e      # Playwright end-to-end tests (builds first)
docker compose up -d  # Full stack (dev mode, host networking)
```

Everything runs on Bun: the server, the build, `bun test` and the Playwright runner. There is no Node.js code path. That matters because `node` on a developer machine is often Bun's shim, so a Bun-only call such as `Bun.file()` or `import.meta.dir` works here and fails in CI. Keep test and support code Bun-native, and let CI prove it.

### Testing

- **Verify the claim, not the code.** A test is only useful if it fails before the fix. Revert the fix, watch the test go red, restore it, watch it go green.
- **Assert on something that only becomes true after the change.** A `toContainText` on text that was already there passes at once and tests nothing. Use `toHaveText` on the specific element, or `expect.poll`.
- **E2E for what a browser sees, unit tests for what the parser sees.** Do not write a test that restates the implementation.
- **Keep it focused.** A handful of tests for the behaviour beats a suite that mirrors the code.

### End-to-End Tests

`bun run test:e2e` builds the app, creates a fresh fixture repo with a local bare
remote in the OS temp dir (`kumidocs-e2e-5870`), and runs the production bundle
against it on port 5870. Nothing touches a real content repo. The fixture is kept
after the run for debugging and wiped at the start of the next one.

First time on a machine: `bunx playwright install chromium`.

- Fixture content lives in `e2e/support/fixture.ts`. Specs must not modify it.
- Tests that create, edit or delete pages make their own pages with
  `uniqueSlug()` and use the slug in titles too, so parallel runs never collide.
- Check that an action really reached git with `remoteLog()` / `remoteFile()`.
- Select elements by role and accessible name. If an element has no name, give
  it one in the app (`aria-label`) rather than reaching for CSS selectors.
- Specs are named `*.e2e.ts` so `bun test` does not pick them up.

### CI

`.github/workflows/ci.yml` runs lint, format check, typecheck, unit tests, build
and the e2e suite on every pull request. `publish.yml` calls the same workflow on
every push to `main` and only publishes to npm if it passes. On failure, the
Playwright report and traces are uploaded as a build artifact.

The Bun version is pinned in `.bun-version`, which CI reads. Bump it there, not in
the workflows.

### Startup Flow

1. Validate repo path
2. `git pull --rebase`
3. Read `.kumidocs.json`
4. Load file tree into memory
5. Build MiniSearch index
6. Start HTTP + WebSocket server
7. Schedule background pull loop

---

## Project Model: Owner + Developer

This project uses a two-role model.

### Project Owner (User)

Strategic direction, requirements, acceptance. Decides what to build, UI/UX, auth provider, deployment strategy, third-party services.

### Lead Developer (AI Agent)

Implementation, technical execution, engineering best practices. Decides implementation details, library versions, code style, error handling, performance optimizations.

### Decision-Making Protocol

**Owner decides**: features, UI/UX, auth config, deployment, third-party services.
**Developer decides**: implementation details, libraries, code style, error handling, perf.
**Requires discussion**: breaking API changes, major architectural shifts, changes to data persistence or security.

**Communication guidelines**:

- Owner -> Developer: clear requirements, feedback on results.
- Developer -> Owner: deliver completed work, ask targeted questions only when blocked. Show your work. Present options with a recommendation instead of asking for decisions.

---

## Code Conventions

### Emoji Rendering (UI Only)

Never render emoji as raw JSX text or `<span>` elements (e.g. `, `).
Always use `<EmojiIcon emoji="..." size={N} />` from `src/components/ui/emoji-icon.tsx`.
This applies to all emojis in React components: theme toggles, status icons, page icons, everything.
Markdown documentation may use raw emoji freely.

### React useEffect

Do not call `useEffect` directly in components. For the rare case of syncing with an external system on mount, use `useMountEffect` from `src/hooks/use-mount-effect.ts`:

```ts
import useMountEffect from "@/hooks/use-mount-effect";

useMountEffect(() => {
  // DOM integration, third-party widgets, browser API subscriptions
});
```

For most cases, prefer these alternatives in order:

1. **Derive state inline**: never `useEffect(() => setX(f(y)), [y])`; compute in render
2. **Data-fetching libraries**: use React Query or similar; never fetch inside effects
3. **Event handlers**: if triggered by a user action, do the work in the handler
4. **`useMountEffect`**: for mount-only effects like DOM integration
5. **`key` prop for resets**: use `<Component key={id} />` for clean remounts instead of effect choreography

### Font Weight

Never use `font-semibold` or `font-medium`. For bold text, always use `font-bold`. This keeps visual hierarchy consistent across the UI.

### Component Structure

- Prefer standard **shadcn** components (`Card`, `Badge`, `Separator`, etc.) over excessive Tailwind class usage.
- Text should be readable at default size with full contrast. Avoid grey text or small text for content (`text-muted-foreground`, `text-xs`, `text-sm`) unless strictly necessary for good UI design.

### SPEC and TASKS Workflow

- Update `SPEC.md` with finalized technical decisions before starting implementation.
- Keep `TASKS.md` in sync: add tasks as discovered, mark done as completed.
- Significant deviations from the spec during implementation must be documented back into `SPEC.md`.

`SPEC.md` is the record, not a plan. Read the section before you change a protocol, an API route, a stored format or an auth decision. A decision that is written down is not reopened without the owner.

### Shared UI Patterns

Before adding a UI element to one view (doc page, slide deck, code file, etc.), check if the same or a similar element already exists in another view. If it does, extract a shared component instead of duplicating the pattern inline.

Examples of shared components already extracted:

- `PageHeaderButton` -- toggle button with icon + label, used in the file page header
- `HeaderMenu` -- hamburger dropdown trigger wrapper, menu items passed as children

---

## Troubleshooting

| Symptom                | Likely cause                              | Fix                                                         |
| ---------------------- | ----------------------------------------- | ----------------------------------------------------------- |
| Server won't start     | Repo path invalid or missing `.git`       | Check `KUMIDOCS_REPO_PATH` points to a valid git repo       |
| SSO redirect loop      | OAuth callback URL mismatch               | Verify `SSO_PROXY_REDIRECT_URL` matches the provider config |
| Git push fails on save | No remote configured or permission denied | Check repo has a remote and the user has push access        |
| Hot reload not working | Port conflict                             | Check nothing else is on 5864/5865/5866                     |
| Search returns nothing | Index not built                           | Restart server; index builds on startup from file tree      |
| Build fails            | TypeScript errors or missing deps         | Run `bun run typecheck` and `bun install` first             |
| E2E server won't start | Port 5870 in use or no Chromium           | Free the port; run `bunx playwright install chromium`       |

---

## Resources

- User docs: `docs/` in repo root
- Technical spec: `SPEC.md`
- Task backlog: `TASKS.md`
- Deployment: `compose.yaml`
