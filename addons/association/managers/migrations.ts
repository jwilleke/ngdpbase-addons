/**
 * The association database's migration ledger. Run by ngdpbase's DatabaseManager through
 * `openAddonDatabase('association', …)` and recorded in `association_schema_migrations`.
 * Each entry is a frozen snapshot of what it did on its date: never edited after it ships;
 * a change is a new, later entry. Every table starts with `association_`.
 */

/** The slice of the SQLite handle a migration uses. */
export interface MigrationDb {
  exec(sql: string): unknown;
}

export interface AssociationMigration {
  /** YYYYMMDDHHMMSS, strictly ascending. */
  id: string;
  description: string;
  up: (db: MigrationDb) => void;
}

/** The record table for this add-on's ledger. */
export const ASSOCIATION_LEDGER_TABLE = 'association_schema_migrations';

const OCCUPANCY_SUBMISSIONS: AssociationMigration = {
  id: '20261024120000',
  description: 'Occupancy information submissions kept for review (#32)',
  up: (db) => {
    db.exec(`
      CREATE TABLE association_occupancy_submissions (
        id           TEXT PRIMARY KEY,
        received_at  TEXT NOT NULL,
        submitted_by TEXT NOT NULL,
        form_version TEXT NOT NULL DEFAULT '',
        unit         TEXT NOT NULL,
        entry_type   TEXT NOT NULL CHECK (entry_type IN ('owner', 'occupant')),
        answers      TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected'))
      );
      CREATE INDEX association_occupancy_submissions_status ON association_occupancy_submissions (status, received_at);
    `);
  }
};

const SUBMITTER_NAME: AssociationMigration = {
  id: '20261026120000',
  description: "The submitter's name kept for showing, beside submitted_by, which holds their identity @id (#2042)",
  up: (db) => {
    db.exec(`ALTER TABLE association_occupancy_submissions ADD COLUMN submitter_name TEXT NOT NULL DEFAULT ''`);
  }
};

const REVIEW_REQUEST: AssociationMigration = {
  id: '20261029120000',
  description: "The core review request each submission is decided through (ngdpbase#2112)",
  up: (db) => {
    db.exec(`
      ALTER TABLE association_occupancy_submissions ADD COLUMN review_id TEXT;
      CREATE UNIQUE INDEX association_occupancy_submissions_review ON association_occupancy_submissions (review_id);
    `);
  }
};

const NOTICES: AssociationMigration = {
  id: '20261206120000',
  description: 'Notices for residents or owners (#62)',
  up: (db) => {
    db.exec(`
      CREATE TABLE association_notices (
        id         TEXT PRIMARY KEY,
        headline   TEXT NOT NULL,
        body       TEXT NOT NULL,
        audience   TEXT NOT NULL CHECK (audience IN ('residents', 'owners')),
        show_from  TEXT NOT NULL,
        show_until TEXT NOT NULL CHECK (show_until >= show_from),
        posted_on  TEXT NOT NULL,
        posted_by  TEXT NOT NULL
      );
      CREATE INDEX association_notices_current ON association_notices (audience, show_from, show_until);
    `);
  }
};

export const ASSOCIATION_MIGRATIONS: AssociationMigration[] = [OCCUPANCY_SUBMISSIONS, SUBMITTER_NAME, REVIEW_REQUEST, NOTICES];
