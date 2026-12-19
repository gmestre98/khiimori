-- +goose Up
-- Money "Together" or "Each person" (per trip): who paid for what, whom it
-- was for, and paying each other back.
--
-- cost_owners says, for one cost of the trip — an expense, a booked activity,
-- a stay or a package — who paid it (NULL = not known / not paid yet) and whom
-- it was for (NULL = split equally between everyone who can edit the trip). No
-- row = not known, split equally. Switching mode never changes any of it.
CREATE TABLE budget.cost_owners (
    trip_id    uuid        NOT NULL,      -- application-level ref to trip.trips
    item_kind  text        NOT NULL CHECK (item_kind IN ('expense', 'plan_item', 'stay', 'package')),
    item_id    uuid        NOT NULL,      -- the cost entry, plan item, stay or package
    paid_by    uuid,                      -- application-level ref to auth.users
    for_user   uuid,                      -- application-level ref to auth.users; NULL = split equally
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (trip_id, item_kind, item_id)
);

-- Paying each other back: from_user gave to_user this much.
CREATE TABLE budget.settlements (
    id         uuid           PRIMARY KEY DEFAULT gen_random_uuid(),
    trip_id    uuid           NOT NULL,   -- application-level ref to trip.trips
    from_user  uuid           NOT NULL,
    to_user    uuid           NOT NULL,
    amount     numeric(12, 2) NOT NULL CHECK (amount > 0),
    created_at timestamptz    NOT NULL DEFAULT now(),
    CHECK (from_user <> to_user)
);
CREATE INDEX settlements_trip_id_idx ON budget.settlements (trip_id);

-- How the trip keeps its money. No row = 'together' (the original behaviour).
CREATE TABLE budget.trip_settings (
    trip_id    uuid        PRIMARY KEY,
    mode       text        NOT NULL DEFAULT 'together' CHECK (mode IN ('together', 'each')),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- People who keep their own spending to themselves on a trip.
CREATE TABLE budget.private_spending (
    trip_id    uuid        NOT NULL,
    user_id    uuid        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (trip_id, user_id)
);

-- +goose Down
DROP TABLE budget.private_spending;
DROP TABLE budget.trip_settings;
DROP TABLE budget.settlements;
DROP TABLE budget.cost_owners;
