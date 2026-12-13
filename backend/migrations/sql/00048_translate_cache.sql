-- +goose Up
-- The translate module's schema: a content-addressed cache of translations so
-- the same text is only ever sent to Cloud Translation once per language.
-- hash is the SHA-256 (hex) of the source text; source is the language the
-- service detected. Owned by the connecting role (see ../README.md).
CREATE SCHEMA IF NOT EXISTS translate;

CREATE TABLE translate.cache (
    hash       text        NOT NULL,
    target     text        NOT NULL,
    translated text        NOT NULL,
    source     text        NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hash, target)
);

-- +goose Down
DROP TABLE translate.cache;
DROP SCHEMA IF EXISTS translate;
