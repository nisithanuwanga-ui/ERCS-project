# Backend API requirements

This document describes the backend API contract and remaining frontend dependencies. All paths below include `/api`. Authentication uses PostgreSQL-backed accounts, invitations, sessions, and CSRF tokens; the frontend supplies no substitute user, session or production records.

## Existing contract connected by the frontend

| Method | Endpoint | Actual response |
|---|---|---|
| GET | `/api/health` | `{ success, message, timestamp }` |
| GET | `/api/db-health` | `{ success, database, databaseTime }`, or HTTP 503 |
| GET | `/api/auth/csrf` | `{ data: { token } }` |
| GET | `/api/auth/me` | `{ data: User }`; HTTP 401 when signed out |
| POST | `/api/auth/login` | `{ email, password, remember }` -> `{ data: User }` and an HttpOnly session cookie |
| POST | `/api/auth/logout` | Revoke the current session; HTTP 204 |
| POST | `/api/auth/activate` | `{ token, name, email, password }`; activates an invited account |
| POST | `/api/auth/change-password` | `{ current_password, password }`; revokes existing sessions |
| PATCH | `/api/profile` | `{ name }` -> `{ data: User }` |
| GET, POST | `/api/users` | Administrator account list and invitation creation |
| GET, PATCH | `/api/users/:id` | Administrator account details and activation state |
| GET | `/api/incidents` | `{ success: true, incidents: [...] }` |
| GET | `/api/incidents/summary` | `{ success: true, data: { counts, distribution, secondary, activity } }` |
| GET | `/api/incidents/:id` | `{ success: true, incident: {...} }` |
| POST | `/api/incidents` | HTTP 201, `{ success: true, incident: {...} }` |
| PATCH | `/api/incidents/:id` | `{ success: true, incident: {...} }` |
| DELETE | `/api/incidents/:id` | HTTP 204, empty body |

Incident creation requires `title`, `description`, `incident_type` and `location`. Optional existing fields: `severity`, `status`, `latitude`, `longitude`. Status values are `reported`, `investigating`, `responding`, `resolved`, `closed`; severity is `low`, `medium`, `high`, `critical`. IDs are positive integers, normalized to strings for frontend links. Latitude/longitude are validated; database failures use a structured API error response.

The incident summary uses stored fields only: `counts` includes `total`, `active`, `critical` (active critical incidents) and `resolved` (resolved or closed); `distribution` groups by incident type; `secondary` groups by severity; `activity` is empty because the incidents schema has no update history.

API failures return JSON with `{ success: false, error: { code, message }, message }`. Unknown API paths return 404, malformed JSON returns 400, oversized request bodies return 413, and database failures use a database-specific code (503 for `/api/db-health`).

The adapter normalizes incident responses to the existing frontend `{ data }` / `{ data, meta }` interface. Search, incident type, severity, status, location, date range (`from`, `to`), oldest/newest ordering and pagination operate in the browser on the complete real incident collection. They are not server-side pagination. `open` and `completed` are collection filters grouping actual status values. Priority/category-ID/team filters are reported as unsupported instead of silently ignoring them. Missing priority, codes, assignments and history are never invented.

## Authentication and account setup

`User` is the existing frontend interface `{ id, name, email, role, active, is_demo? }`. Supported roles are `administrator`, `coordinator`, `resource_manager`, `field_officer`, and `viewer`. Backend account, profile, and invitation routes enforce authentication and administrator permissions.

Login uses the existing PostgreSQL `public.users` table (`UUID` IDs, `full_name`, `organization_name`, `email`, `password_hash`, `role`, and `is_active`). Existing bcrypt password hashes are verified; newly activated accounts and password changes use salted scrypt hashes. The database migration creates the table only for a fresh database and adds separate session, CSRF, invitation, and rate-limit tables. Stored database role `responder` maps to the frontend `field_officer` role. Sessions are random opaque tokens stored as hashes in PostgreSQL and returned only in HttpOnly, SameSite cookies. CSRF tokens are bound to the signed-in session or pre-authentication browser cookie. Login attempts are rate-limited per account and client address. Password changes revoke existing sessions. In a fresh database, create an administrator with `npm run auth:create-admin`; when an existing database has no administrator, an active account can be promoted with `--promote-existing`. Subsequent accounts can be invited through `POST /api/users`. That endpoint returns a one-time activation URL for an administrator to deliver securely; no email provider is configured.

Incident routes require a valid session. All signed-in roles can read incidents; administrators, coordinators and field officers can create incidents; administrators and coordinators can update or delete them. All mutations require the session's CSRF token. CORS allows credentialed requests only from the configured `FRONTEND_URL`; development Vite and production Nginx use a same-origin `/api` proxy.

## Missing management endpoints

| Feature | Exact endpoints required by preserved frontend |
|---|---|
| Resources | `GET /api/resources`, `POST /api/resources`, `GET /api/resources/:id`, `PATCH /api/resources/:id`, `GET /api/resources/summary` |
| Resource requests | `GET /api/resource-requests`, `POST /api/resource-requests`, `GET /api/resource-requests/:id`, `PATCH /api/resource-requests/:id`, `GET /api/resource-requests/summary` |
| Allocations | `GET /api/allocations`, `POST /api/allocations`, `GET /api/allocations/:id`, `GET /api/allocations/summary` |
| Response teams | `GET /api/teams`, `POST /api/teams`, `GET /api/teams/:id`, `PATCH /api/teams/:id`, `GET /api/teams/summary` |
| Inventory adjustment | `POST /api/resources/:id/adjustments` with `{ quantity_delta, reason }` |
| Request review/cancellation | `PATCH /api/resource-requests/:id/status` with `{ status, reason? }` |
| Allocation return | `POST /api/allocations/:id/releases` with `{ quantity, reason }` and `Idempotency-Key` |
| Team assignment | `POST /api/incidents/:id/team-assignments` with `{ team_id }` |
| Assignment changes | `PATCH /api/team-assignments/:id` with `{ status }` |
| Incident notes | `POST /api/incidents/:id/updates` with `{ note }` |

Creation/edit fields already used by `frontend/src/features/modules.ts`:

- Resource: `name, category_id, description, kind, total_quantity, threshold, status, location`.
- Request: `incident_id, resource_id, category_id, quantity, priority, justification` (exactly one resource or category).
- Allocation: `request_id, resource_id, quantity`, plus `Idempotency-Key`.
- Team: `name, type_id, lead_id, member_ids, contact, status`.

Preserved list views expect `{ data: RecordData[], meta: { total, page, pageSize } }`; detail views expect `{ data: RecordData, details? }`. Summary widgets read `data.counts`, `data.distribution`, `data.secondary` and, where applicable, `data.activity`. The teammate should agree these shapes against the TypeScript consumers before implementation. The incident summary route is implemented before `/:id` and reports actual incident counts, incident types and severities.

## Other exact missing endpoints

| Method | Endpoint |
|---|---|
| GET | `/api/dashboard/summary?days=7` or `?days=30` |
| GET | `/api/people` |
| GET | `/api/reference-data` |
| GET | `/api/shortages` |
| POST | `/api/settings/reference-data` with `{ kind, name }` |
| PATCH | `/api/settings/reference-data/:id` with `{ active }` |
| GET | `/api/audit-logs` |

Dashboard charts consume `counts`, `trends`, `resourceAvailability`, `requestPriority`, `allocationActivity`, `teamAvailability`, `shortageCategories`, `urgent`, `urgentRequests`, `resourceAlerts`, and `generatedAt`. Exact field interfaces are preserved in `frontend/src/features/Dashboard.tsx` and `frontend/src/components/layout/HeaderNotifications.tsx`.

Inventory/request/team forms also need reference records and eligible-choice queries. Preserve query parameters and server-side permission filtering used by `RecordEditor.tsx`, `ManagementWorkspaces.tsx`, and `RecordDetails.tsx`; do not return fabricated choices.

## Completion boundary

Home, login and activation UIs and all workspace routes are preserved. Login, activation, session recovery, password changes, profile updates, and user invitations use the PostgreSQL auth schema. Apply the additive auth migration before signing in. Existing accounts can then sign in with their current credentials; administrator-only account management requires an administrator role. Dashboard data and the other management operations remain blocked by the missing APIs above. The prior browser verification predates authentication implementation and did not exercise these new flows.
