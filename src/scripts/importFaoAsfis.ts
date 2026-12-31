import { closeDatabase, getDatabase } from '../data/database';
import { TaxonomyRepository } from '../data/taxonomyRepository';
import { importFaoAsfisFile } from '../services/encyclopedia/providers/faoAsfisImporter';

function fail(message: string): never {
  console.error(`[taxonomy:import-asfis] ${message}`);
  process.exit(1);
}

interface ParsedCliArgs {
  filePath: string;
  snapshotVersion: string;
  persistCandidates: boolean;
  targetEntryName?: string;
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
  let filePath = '';
  let snapshotVersion = '';
  let persistCandidates = false;
  let targetEntryName: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file') {
      filePath = argv[++i] ?? '';
    } else if (arg === '--snapshot') {
      snapshotVersion = argv[++i] ?? '';
    } else if (arg === '--entry') {
      targetEntryName = argv[++i] ?? '';
    } else if (arg === '--persist-candidates') {
      persistCandidates = true;
    } else if (arg === '--source') {
      const requested = (argv[++i] ?? '').toLowerCase();
      if (requested !== 'fao-asfis') {
        fail(`Unsupported source '${requested}'. Only 'fao-asfis' is supported (FishBase is strictly disabled).`);
      }
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }

  if (!filePath.trim()) {
    fail('Missing required --file <path-to-asfis.zip|csv> argument.');
  }
  if (!snapshotVersion.trim()) {
    fail('Missing required --snapshot <version> argument (e.g. 2025.1).');
  }

  return {
    filePath: filePath.trim(),
    snapshotVersion: snapshotVersion.trim(),
    persistCandidates,
    targetEntryName: targetEntryName?.trim() || undefined,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = getDatabase();

  try {
    const repository = new TaxonomyRepository(db);
    const summary = importFaoAsfisFile(args.filePath, {
      snapshotVersion: args.snapshotVersion,
      repository,
      persistCandidates: args.persistCandidates,
      targetEntryName: args.targetEntryName,
      actorUserId: null,
    });

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    closeDatabase();
  }
}

void main().catch((err) => {
  console.error('[taxonomy:import-asfis] Failed:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});
