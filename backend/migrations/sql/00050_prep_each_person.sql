-- +goose Up
-- Prep "Together" or "Each person" (per trip), and private prep lists.
--
-- A to-do or a thing to pack now has an optional owner: NULL is Shared (for
-- everyone on the trip — every one written so far), a user id is that
-- person's own to-do or bag. Ticks remember who ticked. Switching mode never
-- moves anything: what was there stays Shared.
ALTER TABLE packing.items ADD COLUMN owner_id uuid;   -- application-level ref to auth.users
ALTER TABLE packing.items ADD COLUMN packed_by uuid;  -- who ticked it, NULL when not packed
ALTER TABLE packing.todos ADD COLUMN owner_id uuid;
ALTER TABLE packing.todos ADD COLUMN done_by uuid;

-- How the trip keeps its prep. No row = 'together' (the original behaviour).
CREATE TABLE packing.trip_settings (
    trip_id    uuid        PRIMARY KEY,   -- application-level ref to trip.trips
    mode       text        NOT NULL DEFAULT 'together' CHECK (mode IN ('together', 'each')),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- People who keep their own to-dos and bag to themselves on a trip.
CREATE TABLE packing.private_lists (
    trip_id    uuid        NOT NULL,      -- application-level ref to trip.trips
    user_id    uuid        NOT NULL,      -- application-level ref to auth.users
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (trip_id, user_id)
);

-- +goose Down
-- Going back to one list: everyone's own items stay, as shared ones.
DROP TABLE packing.private_lists;
DROP TABLE packing.trip_settings;
ALTER TABLE packing.todos DROP COLUMN done_by;
ALTER TABLE packing.todos DROP COLUMN owner_id;
ALTER TABLE packing.items DROP COLUMN packed_by;
ALTER TABLE packing.items DROP COLUMN owner_id;
