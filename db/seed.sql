-- Schema + demo data for the voice agent.
--
-- This is a simplified representation of what a real schema would look like.
-- It keeps only the tables and columns the agent actually queries.
--
-- Run against your Postgres database:
--   psql -d your_db -f db/seed.sql
--
-- kb_chunks is NOT created here; it is built by the ingest script:
--   npm run ingest

-- ── Extensions ───────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS vector;

-- ── Schema ───────────────────────────────────────────────────────────────────

-- Both parents and children live in this table.
-- Parents: have phone, no dob/birth_year.
-- Children: have dob (full date) and/or birth_year (year of birth).
CREATE TABLE IF NOT EXISTS users (
    user_id    integer PRIMARY KEY,
    first_name text NOT NULL,
    last_name  text NOT NULL,
    phone      text,
    dob        date,
    birth_year smallint
);

-- min_dob/max_dob are DOB-window bounds (dates, not ages):
--   min_dob = earliest birth date eligible (oldest child who can enrol)
--   max_dob = latest birth date eligible  (youngest child who can enrol)
-- status '1' = active; visible = true = shown in searches.
CREATE TABLE IF NOT EXISTS programs (
    program_id   integer PRIMARY KEY,
    name         text NOT NULL,
    category     text,
    price        numeric(8,2),
    weekday      text,
    start_time   text,
    start_date   date,
    session_length text,
    min_dob      date,
    max_dob      date,
    visible      boolean DEFAULT true,
    status       text    DEFAULT '1'
);

-- parent_id → parent, user_id → child, status 1 = active.
CREATE TABLE IF NOT EXISTS program_bookings (
    booking_id serial PRIMARY KEY,
    parent_id  integer REFERENCES users(user_id),
    user_id    integer REFERENCES users(user_id),
    program_id integer REFERENCES programs(program_id),
    status     integer DEFAULT 1
);

-- ── Data ─────────────────────────────────────────────────────────────────────

-- Programs: a representative spread across age groups and categories.
INSERT INTO programs (program_id, name, category, price, weekday, start_time, start_date, session_length, min_dob, max_dob) VALUES
    -- Ages 1-2  (born 2024–2025)
    (100014, 'Training – Ages 1-2',       'training',    95.00, 'Saturday', '9:00 AM',  '2026-09-06', '45 min', '2024-01-01', '2025-12-31'),
    (100015, 'Training – Ages 1-2',       'training',    95.00, 'Sunday',   '10:00 AM', '2026-09-07', '45 min', '2024-01-01', '2025-12-31'),
    -- Ages 3-5  (born 2021–2023)
    (100016, 'Training – Ages 3-5',       'training',   110.00, 'Saturday', '9:00 AM',  '2026-09-06', '60 min', '2021-01-01', '2023-12-31'),
    (100017, 'Training – Ages 3-5',       'training',   110.00, 'Saturday', '10:00 AM', '2026-09-06', '60 min', '2021-01-01', '2023-12-31'),
    (100018, 'Game Day – Ages 3-5',       'game-day',   120.00, 'Sunday',   '9:00 AM',  '2026-09-07', '60 min', '2021-01-01', '2023-12-31'),
    -- Ages 6-9  (born 2017–2020)
    (100019, 'Training – Ages 6-9',       'training',   130.00, 'Saturday', '11:00 AM', '2026-09-06', '75 min', '2017-01-01', '2020-12-31'),
    (100020, 'House League – Ages 6-9',   'house-league',140.00,'Sunday',   '10:00 AM', '2026-09-07', '75 min', '2017-01-01', '2020-12-31'),
    -- Ages 10-12 (born 2014–2016)
    (100021, 'Training – Ages 10-12',     'training',   150.00, 'Saturday', '12:00 PM', '2026-09-06', '90 min', '2014-01-01', '2016-12-31'),
    (100022, 'House League – Ages 10-12', 'house-league',165.00,'Sunday',   '11:00 AM', '2026-09-07', '90 min', '2014-01-01', '2016-12-31'),
    -- Summer camp (multi-age)
    (100023, 'Summer Camp',               'camp',       195.00, 'Monday',   '9:00 AM',  '2026-07-06', '5 days', '2016-01-01', '2023-12-31')
ON CONFLICT DO NOTHING;

-- Users.
-- ⚠ Update the test family phone to your own test caller number
--   so the agent can recognize you when you call.
INSERT INTO users (user_id, first_name, last_name, phone, dob, birth_year) VALUES
    -- Test family (call from the number below to trigger caller recognition)
    (100000001, 'Jordan', 'Rivera', '+10000000000', NULL,         NULL),
    (100000002, 'Alex',   'Rivera', NULL,           '2024-03-15', 2024),
    -- Family 2: two kids in different programs
    (100000003, 'Morgan', 'Chen',   '+10000000001', NULL,         NULL),
    (100000004, 'Sam',    'Chen',   NULL,           NULL,         2022),
    (100000005, 'Casey',  'Chen',   NULL,           NULL,         2018),
    -- Family 3: one kid
    (100000006, 'Taylor', 'Okafor', '+10000000002', NULL,         NULL),
    (100000007, 'Riley',  'Okafor', NULL,           '2015-07-10', 2015)
ON CONFLICT DO NOTHING;

-- Bookings.
INSERT INTO program_bookings (parent_id, user_id, program_id, status) VALUES
    -- Jordan → Alex (2024) → Training Ages 1-2, Saturday 9 AM
    (100000001, 100000002, 100014, 1),
    -- Morgan → Sam (2022) → Training Ages 3-5, Saturday 9 AM
    (100000003, 100000004, 100016, 1),
    -- Morgan → Casey (2018) → Training Ages 6-9, Saturday 11 AM
    (100000003, 100000005, 100019, 1),
    -- Taylor → Riley (2015) → House League Ages 10-12, Sunday 11 AM
    (100000006, 100000007, 100022, 1)
ON CONFLICT DO NOTHING;
