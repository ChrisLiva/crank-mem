import { projectName } from "../../src/hooks/lib/owner.ts";
import { registerProject } from "../../src/hooks/lib/registry.ts";
import { makeCrankHome, makeCrankProject, runCli, seedMemory, withEnv } from "../helpers.ts";

const model = (table: string, cls = "Spell", decorator = "") =>
  `from base import Base\n\n\n${decorator}class ${cls}(Base):\n    __table__ = "${table}"\n`;

/** The queries of `api/sql/dnd/queries.sql`; the test reads each row's line from the file. */
export const DND_QUERIES = [
  "-- name: ListSpells :many",
  "SELECT s.id, src.name",
  "FROM spell s",
  "JOIN source src ON src.id = s.source_id; -- runs from the table",
  "",
  "-- runs from the table",
  "",
  "-- name: GetSpell :one",
  "SELECT * FROM spell WHERE id = $1;",
  "",
  "-- name: ListClasses :many",
  "-- also reads from spell",
  "SELECT * FROM character_class;",
  "",
  "-- name: Upsert :exec",
  "INSERT INTO source (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET n = 1",
  "WHERE n IS DISTINCT FROM spell;",
  "",
  "-- name: Born :many",
  "SELECT EXTRACT(year FROM spell) FROM source;",
  "",
].join("\n");

export type TableProjects = {
  /** The `CRANK_HOME` holding all three registrations; pass it as `{ CRANK_HOME: home }`. */
  home: string;
  /** Holds the models. Its store links nothing. */
  provider: string;
  /** Holds the queries and links the provider. */
  consumer: string;
  /** Installed with a `queries.sql` reading `spell`, linked by nobody. */
  stranger: string;
  /** More installed projects like `consumer`, each linking the provider. */
  extras: string[];
  providerName: string;
  consumerName: string;
  /** Scans each project, so every `code.db` is current. */
  scanAll: () => void;
};

/**
 * Three installed projects under one home: a provider whose models `provide` `spell` (in `dnd/` and
 * `nimble/`, and again in a test file) and `character_class`, a consumer linking it with the SQL
 * queries that read those tables, and an unlinked project reading `spell`. `extraConsumers` adds
 * that many projects with the consumer's `api/sql/dnd/queries.sql`, each linking the provider.
 */
export function tableProjects(extraConsumers = 0): TableProjects {
  const home = makeCrankHome();
  const provider = makeCrankProject({
    "dnd/spells/models.py": model("spell", "Spell", "@dataclass\n"),
    // A `__table__` outside a class body provides nothing.
    "dnd/spells/helper.py": 'def helper():\n    __table__ = "spell"\n',
    "nimble/spells/models.py": model("spell"),
    "aime/features/models.py": model("character_class", "CharacterClass"),
    "dnd/tests/test_models.py": model("spell"),
  });
  const consumer = makeCrankProject({
    "api/sql/empty.sql": "",
    "api/sql/dnd/queries.sql": DND_QUERIES,
    "api/sql/nimble/queries.sql": "-- name: ListNimble :many\nSELECT * FROM spell;\n",
  });
  const stranger = makeCrankProject({
    "queries.sql": "-- name: Other :many\nSELECT * FROM spell;\n",
  });
  const extras = Array.from({ length: extraConsumers }, () =>
    makeCrankProject({ "api/sql/dnd/queries.sql": DND_QUERIES }),
  );
  const all = [provider, consumer, stranger, ...extras];
  for (const root of all) {
    withEnv({ CRANK_HOME: home }, () => registerProject(root));
  }
  for (const root of [consumer, ...extras]) seedMemory(root, [], { links: [projectName(provider)] });
  const scanAll = () => {
    for (const root of all) {
      const run = runCli(root, ["scan"], { CRANK_HOME: home });
      if (run.status !== 0) throw new Error(`scan failed: ${run.stderr}`);
    }
  };
  return {
    home,
    provider,
    consumer,
    stranger,
    extras,
    providerName: projectName(provider),
    consumerName: projectName(consumer),
    scanAll,
  };
}
