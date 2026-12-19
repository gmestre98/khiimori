-- +goose Up
-- With money kept each, the trip's budget is split evenly between everyone
-- who edits the trip, or — when budget_owner is set — it's all that person's.
ALTER TABLE budget.trip_settings ADD COLUMN budget_owner uuid;  -- application-level ref to auth.users

-- +goose Down
ALTER TABLE budget.trip_settings DROP COLUMN budget_owner;
