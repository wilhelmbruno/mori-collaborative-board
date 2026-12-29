CREATE TABLE IF NOT EXISTS users (
    id           UUID PRIMARY KEY,
    issuer       TEXT NOT NULL,
    subject      TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL,
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS boards (
    id         UUID PRIMARY KEY,
    owner_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    snapshot   JSONB NOT NULL DEFAULT '{}'::jsonb,
    revision   BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS boards_owner_idx ON boards (owner_id);

CREATE TABLE IF NOT EXISTS board_collaborators (
    board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role     TEXT NOT NULL,
    added_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (board_id, user_id)
);

CREATE TABLE IF NOT EXISTS board_invite_state (
    board_id UUID PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
    epoch    BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS api_tokens (
    id           UUID PRIMARY KEY,
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    board_id     UUID REFERENCES boards(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS api_tokens_user_idx ON api_tokens (user_id);

CREATE TABLE IF NOT EXISTS board_edits (
    board_id   UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    seq        BIGINT NOT NULL,
    user_id    UUID NOT NULL,
    token_id   UUID,
    origin     TEXT NOT NULL,
    op         TEXT NOT NULL,
    payload    JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (board_id, seq)
);

CREATE INDEX IF NOT EXISTS board_edits_created_idx ON board_edits (created_at);
