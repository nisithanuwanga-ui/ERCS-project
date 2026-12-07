# ERCS team integration

The complete React/TypeScript frontend is under `frontend/`. The Express/PostgreSQL backend is under `backend/`. Docker, Nginx and CI configuration are separate from both implementations.

The source frontend's Home, Login, account activation, Dashboard, incident/resource/request/allocation/team workspaces, Profile, Settings, administration, charts, animations, images and styles are preserved. The backend supports PostgreSQL-backed login, account activation, sessions, profile changes, user invitations, incident CRUD and summaries, and health checks. Other API dependencies are documented in [API requirements](docs/API-REQUIREMENTS.md); protected pages retain their real sign-in guard.

## Local frontend development

```sh
cd frontend
npm ci
npm run dev
```

Vite serves `http://127.0.0.1:5173` and proxies `/api` to `http://127.0.0.1:5000`. Copy `frontend/.env.example` locally to change that target. Do not place secrets in `VITE_*` values.

Configure an untracked `backend/.env`, install backend dependencies with `npm ci`, then run `npm run db:migrate` from `backend/` against the intended PostgreSQL database. Build the backend and, for a new empty database, create the first administrator with `npm run auth:create-admin -- --email admin@example.org --name "ERCS Administrator" --organization "Emergency Services"`. The command asks for the password without displaying it. Existing databases keep their `users` accounts; if one is to become the first administrator, use `npm run auth:create-admin -- --email existing@example.org --promote-existing` only after confirming the account owner. Start the API with `npm run dev`. An administrator can create invitations with `POST /api/users`; the response contains a one-time activation URL. No email service is configured.

## Verification

```sh
cd frontend
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e
```

Browser tests use a real API proxy and do not simulate successful authentication. Install Chromium with `npx playwright install chromium`, or set `PLAYWRIGHT_CHANNEL=chrome` / `msedge` for an installed browser. `PLAYWRIGHT_BASE_URL` targets an already-running frontend such as the local Compose stack; otherwise Playwright starts Vite. For backend-integrated tests, start the real backend first and set `API_TARGET` if its port differs.

From the root, `node scripts/verify-backend.mjs` verifies the backend source/configuration integrity snapshot. See [verification results](docs/VERIFICATION.md), [transfer inventory](docs/frontend-transfer-manifest.json), and [changed files](docs/CHANGED-FILES.md).

## Docker and CI

Follow [Docker instructions](docker/README.md) for local PostgreSQL or the existing external database. CI validates frontend/backend builds, container builds, real disposable incident CRUD, and supported browser flows. The separate image-publication workflow is manual.

Work branch: `samhi-frontend-docker`. The original `devops` folder is the untouched backup; none of its legacy backend implementation is included here.


Implemented!!
test 02
