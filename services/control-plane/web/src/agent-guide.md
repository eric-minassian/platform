# platform.ericminassian.com

A private, invite-only PaaS. It runs TypeScript apps at `https://<app>.ericminassian.com` with sign-in, a document database, queues, events, crons, file storage, transactional email, secrets, per-PR previews, and logs, traces, metrics and errors built in. App repos contain no infrastructure code and no AWS credentials.

## For AI agents

- Work through the `plat` CLI, not this website. The web console needs a person to sign in with GitHub, so don't try to sign in.
- Every command accepts `--json`. `plat --help` and `plat <command> --help` list the flags.
- This guide is also plain text at https://platform.ericminassian.com/llms.txt. If your fetch tool summarized this page, download that file (for example with `curl`) to get the exact commands.

## 1. Set up

You need Node.js 24+, pnpm, git, and the GitHub CLI (`gh`) signed in to an invited GitHub account.

```sh
npm install -g @ericminassian/plat
gh auth status
plat login      # exchanges `gh auth token` for a platform token
plat whoami
```

If `plat login` fails with `not_a_member`, stop and tell the user. Their GitHub account must be added to `members` in `platform.config.ts` at https://github.com/eric-minassian/platform.

## 2. Create an app

```sh
plat init <name>
cd <name>
pnpm install
plat apps create <name> --repo <owner>/<name>   # before the first push, or CI deploys are rejected
git init && git add -A && git commit -m "Initial commit"
gh repo create <owner>/<name> --private --source . --push
```

The app goes in your personal org unless you pass `--org <org>` (see "Share an app" below). CI deploys only from repositories owned by a platform member or by the app's org's linked GitHub account, so a repo in a GitHub organization needs that organization linked to the app's org first.

Then read `AGENTS.md` in the new app before you change anything. It covers `plat.config.ts`, the `@ericminassian/platform` SDK, recipes, local development and debugging.

## 3. Ship

- The repo's `.github/workflows/platform.yml` (from the template) tests and deploys. It signs in with GitHub OIDC; don't add AWS credentials or deploy secrets.
- A pull request deploys a preview to `https://<name>--pr-<n>.ericminassian.com` and comments the URL on the PR. Closing the PR removes it.
- A merge to `main` deploys `https://<name>.ericminassian.com`.

## Existing apps

```sh
plat apps list
plat apps show <name>
```

Clone the app's repo and read its `AGENTS.md`.

## Share an app

Every app belongs to an org, and every member of an org manages its apps: deploys, secrets, data and settings. The org's owners also add and remove members, link a GitHub account and move apps out.

```sh
plat members                                  # platform members: who can be added
plat orgs create <org> [--description <text>]
plat orgs add <org> <github> [--role owner]
plat apps move <app> --org <org>
plat orgs link <org> <github-account>
plat orgs list
plat orgs show <org>
```

`plat orgs link` lets CI deploy the org's apps from repositories that GitHub account (a user or a GitHub organization) owns. Whoever can push to such a repository's `main` can deploy its app's prod.

## Private sites and previews

An app's stages are open to anyone until you protect them. Run these in the app's directory, or pass `--app <name>`.

```sh
plat access                          # which stages are protected, and who gets in
plat access protect previews         # every stage but prod; `all` includes prod, `none` opens them again
plat access allow <who>...           # a platform member's GitHub username, an email address, or @<domain>
plat access deny <who>...
plat access token [--stage pr-3] [--for 1h]   # a stage's access cookie for a script, up to 30d
plat access rotate                   # ends every cookie and token: everyone signs in again
```

The app's org's members and platform admins always get in. Other visitors sign in at the web console, platform members with GitHub and anyone else with email, and are sent back. Every change signs everyone out of the protected stages until they sign in again. A script that can't sign in (publishing from another machine) sends `plat access token`'s output as its `Cookie` header (`curl -b "$(plat access token)" …`); anyone holding it gets in until it expires or `plat access rotate`. CI's browser tests keep running against protected stages: their Playwright config's `storageState: deploymentState()` (as in the template) carries the deployment's pin, or the access token the app workflow mints for a deploy without one, and either passes the check. `/__platform/health` stays open to anyone, and a protected prod is left out of the public directory.

## Observe and operate

Run these in the app's directory, or pass `--app <name>`. `--stage` defaults to `prod`; previews are `pr-<n>`.

```sh
plat logs --since 30m [--filter error] [--follow]
plat logs --level error --route /api/items/:id --status 5xx
plat logs --around <time> --stream web
plat logs --since 6h --insights 'stats count() by bin(5m), status'
plat errors [<fingerprint> --occurrences]
plat traces [--failed] [--min-ms 1000]
plat traces <traceId>
plat metrics --since 6h
plat metrics --metric requests --stat percent --filter status=5xx --by route
plat alerts list|history
plat alerts create --name "5xx" --metric requests --stat percent --filter status=5xx --op above --threshold 2 --minutes 5
plat data [collection] [--partition key=value]
plat deployments
plat rollback [--to <deploymentId>]
plat secrets set <NAME> [--shared] < value.txt
plat cron run <name>
plat email [--since 7d]
plat email suppressed
plat email unsuppress <address>
plat email resume
```

## Rules

- No CDK, CloudFormation, Terraform or `@aws-sdk/*` in apps. Declare what the app needs in `plat.config.ts` and use it through `@ericminassian/platform`.
- Never commit secrets. Use `plat secrets set`, and `.env.local` (git-ignored) for local development.
