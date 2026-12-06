# Liberty Puzzle Club — portable bundle

This folder is a self-contained copy of the **CCE Liberty Puzzle Club** module, extracted from the `collectors-curators-enthusiasts` repository. It contains Resend transactional email, Magic Link sign-in, member invitations, the Resend delivery webhook and Admin email diagnostics, as TypeScript Cloud Functions for Firebase. It works on macOS, Linux and Windows.

```text
liberty-puzzle-club/
├── README.md                                    this file
├── docs/
│   ├── architecture/ADR-005-liberty-puzzle-club-resend-email.md     design decisions
│   └── modules/liberty-puzzle-club/RESEND-DEVOPS-RUNBOOK.md         setup steps and tracker
└── packages/
    ├── contracts/schemas/liberty-puzzle-club.schema.json            data contract
    └── liberty-puzzle-club-functions/                               the code: run commands here
```

The layout matches the repository, so links and test paths work unchanged. If the computer has access to the GitHub repository, cloning it gives you the same files and the full CCE project.

## 1. Install the tools

| Tool | Needed for | Get it |
|---|---|---|
| **Node.js 22** | Everything (`.nvmrc` pins it) | nodejs.org, or `nvm install 22` (macOS/Linux), `fnm install 22`, or `winget install OpenJS.NodeJS.LTS` (Windows) |
| **Java 21+** | Firestore emulator tests only | Temurin 21 from adoptium.net, or `brew install --cask temurin@21`, or `winget install EclipseAdoptium.Temurin.21.JDK` |
| **Google Cloud CLI** (`gcloud`) | Deploy-time IAM steps and `bootstrap-admin` | cloud.google.com/sdk |
| **Git** | Making a new bundle | git-scm.com |

You don't need a global Firebase CLI install: the right version is installed with the package, so run it as `npx firebase`.

## 2. Set up

macOS / Linux:

```bash
cd liberty-puzzle-club/packages/liberty-puzzle-club-functions
```

Windows (PowerShell):

```powershell
cd liberty-puzzle-club\packages\liberty-puzzle-club-functions
```

Then, on any system:

```bash
npm run setup
```

`npm run setup` checks the tools, does a clean install (`npm ci`), and runs the typecheck, the unit tests and the Firestore emulator tests, then builds. If Java is missing it skips the emulator tests and says so; you can also skip them on purpose with `npm run setup -- --skip-emulator`. To also create an environment file, run `npm run setup -- --project <firebase-project-id>`.

## 3. Sign in on this computer

```bash
npx firebase login
```

```bash
gcloud auth login
```

```bash
gcloud auth application-default login
```

## 4. Configure and deploy

Follow `docs/modules/liberty-puzzle-club/RESEND-DEVOPS-RUNBOOK.md`. Every command in it works the same on macOS, Linux and Windows. In short:

```bash
npm run check-config -- .env.<firebase-project-id>
```

```bash
npx firebase deploy --only functions:liberty-puzzle-club --project <firebase-project-id>
```

```bash
npm run bootstrap-admin -- --project <firebase-project-id> --email <admin address> --name "<display name>"
```

## What is not in this bundle, and why

| Not included | Why | What to do |
|---|---|---|
| `node_modules/`, `lib/` | Built for one operating system | `npm run setup` rebuilds them |
| Resend API key, webhook secret | Secrets never travel in files | They live in each Firebase project's Secret Manager. Nothing to copy: sign in and the functions and `bootstrap-admin` read them there |
| `.env.<project>` files not yet committed | Only committed files are bundled | Copy them separately, or recreate them from `.env.example`. **Keep the environment's existing `LPC_TENANT_UUID`**; a new one points the functions at an empty club |
| `.env.local`, `.secret.local`, logs | Local-only and possibly sensitive | Never copy these between computers |

## Make a fresh bundle

From a Git checkout of the repository (on any computer):

```bash
cd packages/liberty-puzzle-club-functions
```

```bash
npm run bundle
```

This writes `dist/liberty-puzzle-club-portable-<commit>.zip` and a `.sha256` file next to it. Only committed files are bundled, and the command refuses to build if anything secret-looking was committed. After copying, check the zip on the other computer: `shasum -a 256 <zip>` on macOS/Linux, or `Get-FileHash <zip> -Algorithm SHA256` on Windows, and compare with the `.sha256` file.

## Rules that travel with the code

- Original CCE governance applies: Firebase-native runtime, private by default, tenant isolation, and no credentials in files.
- Raw sign-in tokens are never stored or logged. Only their SHA-256 hashes are.
- Open and click tracking stay off, both in `.env` and in the Resend domain settings.
- The data collections the functions use (`lpc*`) are server-only. Firestore Security Rules must deny the app any direct access to them.
