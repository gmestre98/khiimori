-- +goose Up
-- Journal "Together" or "Each person" (per trip), and private journals.
--
-- A journal entry now has an optional owner: NULL is the trip's shared
-- ("Together") entry for the day — every entry written so far — and a user id
-- is that person's own entry, written while the trip keeps a journal each.
-- So a day has at most one shared entry plus one per person. Switching mode
-- never moves or merges anything: both kinds stay and are read side by side.
ALTER TABLE journal.journal_entries ADD COLUMN owner_id uuid;
ALTER TABLE journal.journal_entries DROP CONSTRAINT journal_entries_day_id_key;
CREATE UNIQUE INDEX journal_entries_day_owner_uq ON journal.journal_entries
    (day_id, (COALESCE(owner_id, '00000000-0000-0000-0000-000000000000'::uuid)));

-- How the trip keeps its journal. No row = 'together' (the original behaviour).
CREATE TABLE journal.trip_settings (
    trip_id    uuid        PRIMARY KEY,   -- application-level ref to trip.trips
    mode       text        NOT NULL DEFAULT 'together' CHECK (mode IN ('together', 'each')),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- People who keep their own journal (and the People notes they collected) to
-- themselves on a trip. No row = readable by everyone on the trip.
CREATE TABLE journal.private_journals (
    trip_id    uuid        NOT NULL,      -- application-level ref to trip.trips
    user_id    uuid        NOT NULL,      -- application-level ref to auth.users
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (trip_id, user_id)
);

-- +goose Down
DROP TABLE journal.private_journals;
DROP TABLE journal.trip_settings;
DROP INDEX journal.journal_entries_day_owner_uq;
-- Personal entries can't fit the one-per-day shape: they are removed (with
-- their photos' rows; the stored objects are left for the bucket lifecycle).
DELETE FROM journal.photos WHERE journal_entry_id IN
    (SELECT id FROM journal.journal_entries WHERE owner_id IS NOT NULL);
DELETE FROM journal.journal_entries WHERE owner_id IS NOT NULL;
ALTER TABLE journal.journal_entries ADD CONSTRAINT journal_entries_day_id_key UNIQUE (day_id);
ALTER TABLE journal.journal_entries DROP COLUMN owner_id;
