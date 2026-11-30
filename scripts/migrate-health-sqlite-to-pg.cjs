'use strict';
const { migrateSqliteToPg } = require('../lib/health/postgres/migrate-sqlite.cjs');

function parseArgs(argv) {
  const args = {
    sourcePath: '',
    pgUrl: process.env.ULTRON_PG_URL || process.env.ULTRON_PG_TEST_URL || '',
    execute: false,
    onNonEmpty: 'refuse',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--source' && argv[i + 1]) {
      args.sourcePath = argv[++i];
    } else if (arg === '--pg-url' && argv[i + 1]) {
      args.pgUrl = argv[++i];
    } else if (arg === '--execute') {
      args.execute = true;
    } else if (arg === '--dry-run') {
      args.execute = false;
    } else if (arg.startsWith('--on-non-empty=')) {
      args.onNonEmpty = arg.split('=')[1];
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else {
      throw new Error(`UNKNOWN_ARG:${arg}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/migrate-health-sqlite-to-pg.cjs --source <sqlite-path> [--pg-url <url> | env ULTRON_PG_URL] [--dry-run | --execute] [--on-non-empty=refuse|upsert]');
    process.exit(0);
  }
  if (!args.sourcePath) {
    throw new Error('MISSING_SOURCE_FLAG: --source <sqlite-path> is required (production health.sqlite is never opened implicitly)');
  }
  if (!args.pgUrl) {
    throw new Error('MISSING_PG_URL: pass --pg-url or set ULTRON_PG_URL / ULTRON_PG_TEST_URL');
  }
  const result = await migrateSqliteToPg({
    sourcePath: args.sourcePath,
    pgConfig: { connectionString: args.pgUrl },
    execute: args.execute,
    onNonEmpty: args.onNonEmpty,
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch(err => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
