/**
 * D1 schema and queries. The Worker creates the tables itself on first use
 * (CREATE TABLE IF NOT EXISTS), so a fresh database works without a migration step.
 * Scores are stored as integer thousandths (7.345 → 7345) to avoid float rounding.
 *
 * Schema changes must be additive, applied in migrate() below, because existing
 * databases keep their old tables (CREATE TABLE IF NOT EXISTS does nothing for them).
 */
import { CRITERIA, type Criterion, type RatingRow } from '../src/lib/score.ts';

// brought_by is nullable: beers imported from earlier years have no known owner.
const CREATE_BEERS = `CREATE TABLE IF NOT EXISTS beers (
    id INTEGER PRIMARY KEY,
    year INTEGER NOT NULL REFERENCES tastings(year),
    brought_by INTEGER REFERENCES participants(id),
    name TEXT NOT NULL,
    brewery TEXT NOT NULL DEFAULT '',
    abv REAL,
    description TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    unranked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tastings (
    year INTEGER PRIMARY KEY,
    criteria TEXT NOT NULL,
    revealed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS participants (
    id INTEGER PRIMARY KEY,
    year INTEGER NOT NULL REFERENCES tastings(year),
    name TEXT NOT NULL,
    joined_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (year, name COLLATE NOCASE)
  )`,
  CREATE_BEERS,
  `CREATE TABLE IF NOT EXISTS ratings (
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    beer_id INTEGER NOT NULL REFERENCES beers(id) ON DELETE CASCADE,
    criterion TEXT NOT NULL,
    score_milli INTEGER NOT NULL CHECK (score_milli BETWEEN 1000 AND 11000),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (participant_id, beer_id, criterion)
  )`,
  `CREATE INDEX IF NOT EXISTS ratings_beer ON ratings(beer_id)`,
  // One free-text comment per person per beer, given together with the scores.
  `CREATE TABLE IF NOT EXISTS comments (
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    beer_id INTEGER NOT NULL REFERENCES beers(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (participant_id, beer_id)
  )`,
  `CREATE INDEX IF NOT EXISTS comments_beer ON comments(beer_id)`,
  // Small key/value store. 'criteria' holds the criteria new tastings start with
  // (JSON, same shape as tastings.criteria); without a row, CRITERIA from score.ts is used.
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const ready = new WeakSet<D1Database>();

export async function ensureSchema(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  await migrate(db);
  ready.add(db);
}

/** Brings databases created by earlier versions up to the current schema. Safe to run every time. */
async function migrate(db: D1Database): Promise<void> {
  const { results: columns } = await db.prepare('PRAGMA table_info(beers)').all<{ name: string; notnull: number }>();
  const has = (name: string) => columns.some((c) => c.name === name);
  const add: D1PreparedStatement[] = [];
  if (!has('description')) add.push(db.prepare("ALTER TABLE beers ADD COLUMN description TEXT NOT NULL DEFAULT ''"));
  if (!has('note')) add.push(db.prepare("ALTER TABLE beers ADD COLUMN note TEXT NOT NULL DEFAULT ''"));
  if (!has('unranked')) add.push(db.prepare('ALTER TABLE beers ADD COLUMN unranked INTEGER NOT NULL DEFAULT 0'));
  if (add.length) await db.batch(add);

  // joined_at came after names started being pre-filled for each year. Everyone who had
  // already scored, commented or brought a beer clearly took part, so they count as joined.
  const { results: participantColumns } = await db.prepare('PRAGMA table_info(participants)').all<{ name: string }>();
  if (!participantColumns.some((c) => c.name === 'joined_at')) {
    await db.batch([
      db.prepare('ALTER TABLE participants ADD COLUMN joined_at TEXT'),
      db.prepare(
        `UPDATE participants SET joined_at = datetime('now')
         WHERE id IN (SELECT participant_id FROM ratings)
            OR id IN (SELECT participant_id FROM comments)
            OR id IN (SELECT brought_by FROM beers WHERE brought_by IS NOT NULL)`,
      ),
    ]);
  }

  // The first version had brought_by NOT NULL. SQLite cannot drop that constraint in place,
  // so the table is recreated, but only while it is empty: dropping a table with rows
  // would cascade-delete their ratings.
  if (columns.find((c) => c.name === 'brought_by')?.notnull) {
    const count = (await db.prepare('SELECT COUNT(*) AS n FROM beers').first<number>('n')) ?? 0;
    if (count === 0) await db.batch([db.prepare('DROP TABLE beers'), db.prepare(CREATE_BEERS)]);
    else console.warn('beers.brought_by is still NOT NULL because the table has rows; beers without an owner cannot be stored');
  }
}

export interface Tasting {
  year: number;
  criteria: Criterion[];
  revealed: boolean;
}

export interface Participant {
  id: number;
  year: number;
  name: string;
  /**
   * Whether the person has picked their name this year. Each year starts with a list of
   * names to choose from, and only the people who actually show up count as joined.
   */
  joined: boolean;
}

export interface Beer {
  id: number;
  year: number;
  /** null for imported beers where nobody knows who brought them. */
  broughtBy: number | null;
  name: string;
  brewery: string;
  abv: number | null;
  description: string;
  note: string;
  /** Shown with its scores but left out of the ranking ("utenfor konkurranse"). */
  unranked: boolean;
}

interface TastingRow { year: number; criteria: string; revealed_at: string | null }
interface BeerRow { id: number; year: number; brought_by: number | null; name: string; brewery: string; abv: number | null; description: string; note: string; unranked: number }
const BEER_COLUMNS = 'id, year, brought_by, name, brewery, abv, description, note, unranked';
interface ParticipantRow { id: number; year: number; name: string; joined_at: string | null }
const PARTICIPANT_COLUMNS = 'id, year, name, joined_at';

const toTasting = (r: TastingRow): Tasting => ({ year: r.year, criteria: JSON.parse(r.criteria), revealed: r.revealed_at != null });
const toParticipant = (r: ParticipantRow): Participant => ({ id: r.id, year: r.year, name: r.name, joined: r.joined_at != null });
const toBeer = (r: BeerRow): Beer => ({
  id: r.id, year: r.year, broughtBy: r.brought_by, name: r.name, brewery: r.brewery, abv: r.abv, description: r.description, note: r.note, unranked: r.unranked === 1,
});

export async function getTasting(db: D1Database, year: number): Promise<Tasting | null> {
  const row = await db.prepare('SELECT year, criteria, revealed_at FROM tastings WHERE year = ?').bind(year).first<TastingRow>();
  return row ? toTasting(row) : null;
}

/**
 * Returns the tasting for a year. If it does not exist yet, creates it with the criteria
 * for new years (getDefaultCriteria) and the given starting participants. The participants are added only on
 * creation, so people the admin deletes later do not come back.
 */
export async function ensureTasting(db: D1Database, year: number, participants: readonly string[] = []): Promise<Tasting> {
  const existing = await getTasting(db, year);
  if (existing) return existing;
  const criteria = await getDefaultCriteria(db);
  const created = await db.prepare('INSERT OR IGNORE INTO tastings (year, criteria) VALUES (?, ?)').bind(year, JSON.stringify(criteria)).run();
  // Only the request that actually created the row adds the participants.
  if (created.meta.changes === 1 && participants.length) {
    await db.batch(participants.map((name) => db.prepare('INSERT OR IGNORE INTO participants (year, name) VALUES (?, ?)').bind(year, name)));
  }
  return (await getTasting(db, year))!;
}

/** The criteria a new year's tasting starts with: what the admin has set, or CRITERIA from score.ts. */
export async function getDefaultCriteria(db: D1Database): Promise<Criterion[]> {
  const value = await db.prepare("SELECT value FROM settings WHERE key = 'criteria'").first<string>('value');
  return value ? JSON.parse(value) : [...CRITERIA];
}

export async function setDefaultCriteria(db: D1Database, criteria: readonly Criterion[]): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('criteria', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(criteria))
    .run();
}

export async function setTastingCriteria(db: D1Database, year: number, criteria: readonly Criterion[]): Promise<void> {
  await db.prepare('UPDATE tastings SET criteria = ? WHERE year = ?').bind(JSON.stringify(criteria), year).run();
}

/** How many scores have been given for one criterion in a year. */
export async function countRatingsForCriterion(db: D1Database, year: number, criterion: string): Promise<number> {
  return (await db
    .prepare('SELECT COUNT(*) AS n FROM ratings r JOIN beers b ON b.id = r.beer_id WHERE b.year = ? AND r.criterion = ?')
    .bind(year, criterion)
    .first<number>('n')) ?? 0;
}

export async function listTastings(db: D1Database): Promise<{ year: number; revealed: boolean; beerCount: number }[]> {
  const { results } = await db
    .prepare(
      `SELECT t.year, t.revealed_at, (SELECT COUNT(*) FROM beers b WHERE b.year = t.year) AS beer_count
       FROM tastings t ORDER BY t.year DESC`,
    )
    .all<{ year: number; revealed_at: string | null; beer_count: number }>();
  return results.map((r) => ({ year: r.year, revealed: r.revealed_at != null, beerCount: r.beer_count }));
}

export async function setRevealed(db: D1Database, year: number, revealed: boolean): Promise<void> {
  await db
    .prepare("UPDATE tastings SET revealed_at = CASE WHEN ? THEN COALESCE(revealed_at, datetime('now')) ELSE NULL END WHERE year = ?")
    .bind(revealed ? 1 : 0, year)
    .run();
}

export async function listParticipants(db: D1Database, year: number): Promise<Participant[]> {
  const { results } = await db
    .prepare(`SELECT ${PARTICIPANT_COLUMNS} FROM participants WHERE year = ? ORDER BY name COLLATE NOCASE`)
    .bind(year)
    .all<ParticipantRow>();
  return results.map(toParticipant);
}

export async function getParticipant(db: D1Database, id: number): Promise<Participant | null> {
  const row = await db.prepare(`SELECT ${PARTICIPANT_COLUMNS} FROM participants WHERE id = ?`).bind(id).first<ParticipantRow>();
  return row ? toParticipant(row) : null;
}

/** Finds a participant by name (case-insensitive) or creates one. */
export async function findOrCreateParticipant(db: D1Database, year: number, name: string): Promise<Participant> {
  await db.prepare('INSERT OR IGNORE INTO participants (year, name) VALUES (?, ?)').bind(year, name).run();
  return toParticipant((await db
    .prepare(`SELECT ${PARTICIPANT_COLUMNS} FROM participants WHERE year = ? AND name = ? COLLATE NOCASE`)
    .bind(year, name)
    .first<ParticipantRow>())!);
}

/** Records that the person has picked their name, so they count as taking part this year. */
export async function markJoined(db: D1Database, id: number): Promise<void> {
  await db.prepare("UPDATE participants SET joined_at = datetime('now') WHERE id = ? AND joined_at IS NULL").bind(id).run();
}

/** Undoes joining: the person is no longer taking part, and their scores and comments are removed. */
export async function resetParticipant(db: D1Database, id: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM ratings WHERE participant_id = ?').bind(id),
    db.prepare('DELETE FROM comments WHERE participant_id = ?').bind(id),
    db.prepare('UPDATE participants SET joined_at = NULL WHERE id = ?').bind(id),
  ]);
}

export async function deleteParticipant(db: D1Database, id: number): Promise<void> {
  await db.prepare('DELETE FROM participants WHERE id = ?').bind(id).run();
}

export async function countBeersBroughtBy(db: D1Database, participantId: number): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM beers WHERE brought_by = ?').bind(participantId).first<number>('n')) ?? 0;
}

export async function listBeers(db: D1Database, year: number): Promise<Beer[]> {
  const { results } = await db
    .prepare(`SELECT ${BEER_COLUMNS} FROM beers WHERE year = ? ORDER BY id`)
    .bind(year)
    .all<BeerRow>();
  return results.map(toBeer);
}

export async function getBeer(db: D1Database, id: number): Promise<Beer | null> {
  const row = await db.prepare(`SELECT ${BEER_COLUMNS} FROM beers WHERE id = ?`).bind(id).first<BeerRow>();
  return row ? toBeer(row) : null;
}

export interface BeerInput {
  name: string;
  brewery: string;
  abv: number | null;
  /** Short free text from whoever brought the beer. undefined on an update keeps the old one. */
  description?: string;
}

export async function createBeer(db: D1Database, year: number, broughtBy: number, input: BeerInput): Promise<Beer> {
  const row = await db
    .prepare(`INSERT INTO beers (year, brought_by, name, brewery, abv, description) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${BEER_COLUMNS}`)
    .bind(year, broughtBy, input.name, input.brewery, input.abv, input.description ?? '')
    .first<BeerRow>();
  return toBeer(row!);
}

export async function updateBeer(db: D1Database, id: number, input: BeerInput): Promise<void> {
  await db
    .prepare('UPDATE beers SET name = ?, brewery = ?, abv = ?, description = COALESCE(?, description) WHERE id = ?')
    .bind(input.name, input.brewery, input.abv, input.description ?? null, id)
    .run();
}

export async function deleteBeer(db: D1Database, id: number): Promise<void> {
  await db.prepare('DELETE FROM beers WHERE id = ?').bind(id).run();
}

export async function listRatings(db: D1Database, year: number): Promise<RatingRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.beer_id AS beerId, r.participant_id AS participantId, r.criterion, r.score_milli AS milli
       FROM ratings r JOIN beers b ON b.id = r.beer_id WHERE b.year = ?`,
    )
    .bind(year)
    .all<RatingRow>();
  return results;
}

/**
 * Sets or clears (null) one participant's scores for one beer, and their comment if one is
 * given (an empty comment removes it), all in one transaction.
 */
export async function saveRatings(
  db: D1Database, participantId: number, beerId: number, scores: Record<string, number | null>, comment?: string,
): Promise<void> {
  const statements = Object.entries(scores).map(([criterion, milli]) =>
    milli == null
      ? db.prepare('DELETE FROM ratings WHERE participant_id = ? AND beer_id = ? AND criterion = ?').bind(participantId, beerId, criterion)
      : db
          .prepare(
            `INSERT INTO ratings (participant_id, beer_id, criterion, score_milli) VALUES (?, ?, ?, ?)
             ON CONFLICT (participant_id, beer_id, criterion) DO UPDATE SET score_milli = excluded.score_milli, updated_at = datetime('now')`,
          )
          .bind(participantId, beerId, criterion, milli),
  );
  if (comment !== undefined) statements.push(commentStatement(db, participantId, beerId, comment));
  if (statements.length) await db.batch(statements);
}

export interface CommentRow {
  beerId: number;
  participantId: number;
  text: string;
}

export async function listComments(db: D1Database, year: number): Promise<CommentRow[]> {
  const { results } = await db
    .prepare(
      `SELECT c.beer_id AS beerId, c.participant_id AS participantId, c.text
       FROM comments c JOIN beers b ON b.id = c.beer_id WHERE b.year = ?`,
    )
    .bind(year)
    .all<CommentRow>();
  return results;
}

function commentStatement(db: D1Database, participantId: number, beerId: number, text: string): D1PreparedStatement {
  return text
    ? db
        .prepare(
          `INSERT INTO comments (participant_id, beer_id, text) VALUES (?, ?, ?)
           ON CONFLICT (participant_id, beer_id) DO UPDATE SET text = excluded.text, updated_at = datetime('now')`,
        )
        .bind(participantId, beerId, text)
    : db.prepare('DELETE FROM comments WHERE participant_id = ? AND beer_id = ?').bind(participantId, beerId);
}
