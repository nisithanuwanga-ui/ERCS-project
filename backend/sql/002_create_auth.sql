-- Match the existing ERCS PostgreSQL account table. Existing deployments already
-- store user IDs as UUIDs and bcrypt password hashes in public.users.
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name VARCHAR(120) NOT NULL,
    organization_name VARCHAR(200) NOT NULL,
    email VARCHAR(254) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(30) NOT NULL DEFAULT 'responder',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower_unique
    ON users (lower(email));

CREATE TABLE IF NOT EXISTS ercs_auth_sessions (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ercs_auth_sessions_user_expiry
    ON ercs_auth_sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS ercs_auth_csrf_tokens (
    token_hash CHAR(64) PRIMARY KEY,
    preauth_hash CHAR(64),
    session_id BIGINT REFERENCES ercs_auth_sessions(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    CHECK ((session_id IS NULL) <> (preauth_hash IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_ercs_auth_csrf_expiry
    ON ercs_auth_csrf_tokens(expires_at);

CREATE TABLE IF NOT EXISTS ercs_auth_invitations (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ercs_auth_invitations_user
    ON ercs_auth_invitations(user_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS ercs_auth_login_buckets (
    bucket_hash CHAR(64) PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
);

CREATE INDEX IF NOT EXISTS idx_ercs_auth_login_buckets_window
    ON ercs_auth_login_buckets(window_started_at);
