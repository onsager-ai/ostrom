CREATE SCHEMA ostrom_status_oauth;
REVOKE ALL ON SCHEMA ostrom_status_oauth FROM PUBLIC;

CREATE TABLE ostrom_status_oauth.signing_key (
  id integer PRIMARY KEY CHECK (id = 1),
  key text COLLATE "C" NOT NULL CHECK (key ~ '^[A-Za-z0-9_-]{43}$')
);

CREATE TABLE ostrom_status_oauth.approval (
  id integer PRIMARY KEY CHECK (id = 1),
  hash text COLLATE "C" NOT NULL CHECK (hash ~ '^[A-Za-z0-9_-]{43}$'),
  expires bigint NOT NULL
);

CREATE TABLE ostrom_status_oauth.token (
  hash text COLLATE "C" PRIMARY KEY CHECK (hash ~ '^[A-Za-z0-9_-]{43}$'),
  resource text COLLATE "C" NOT NULL,
  scope text COLLATE "C" NOT NULL,
  expires bigint NOT NULL
);

CREATE TABLE ostrom_status_oauth.authorization_code (
  hash text COLLATE "C" PRIMARY KEY CHECK (hash ~ '^[A-Za-z0-9_-]{43}$'),
  client_id text COLLATE "C" NOT NULL,
  redirect_uri text COLLATE "C" NOT NULL,
  challenge text COLLATE "C" NOT NULL,
  resource text COLLATE "C" NOT NULL,
  expires bigint NOT NULL
);

REVOKE ALL ON ALL TABLES IN SCHEMA ostrom_status_oauth FROM PUBLIC;
