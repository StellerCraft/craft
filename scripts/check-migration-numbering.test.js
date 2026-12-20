const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const {
  checkMigrationNumbering,
  findDuplicateMigrationPrefixes,
  findMalformedMigrationNames,
  findNewDuplicateMigrationPrefixes,
} = require('./check-migration-numbering');

const fixtureDirectories = [];

function makeFixture(filenames) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-numbering-'));
  fixtureDirectories.push(directory);
  for (const filename of filenames) fs.writeFileSync(path.join(directory, filename), '');
  return directory;
}

afterEach(() => {
  for (const directory of fixtureDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('findDuplicateMigrationPrefixes', () => {
  it('returns no groups when migration numbers are unique', () => {
    const directory = makeFixture(['001_initial.sql', '002_next.sql']);
    assert.deepEqual(findDuplicateMigrationPrefixes(directory), []);
  });

  it('lists every file in each duplicate prefix group', () => {
    const directory = makeFixture(['014_first.sql', '014_second.sql', '015_next.sql']);
    assert.deepEqual(findDuplicateMigrationPrefixes(directory), [
      ['014', ['014_first.sql', '014_second.sql']],
    ]);
  });

  it('treats prefixes with different zero padding as the same number', () => {
    const directory = makeFixture(['14_first.sql', '014_second.sql']);
    const groups = findDuplicateMigrationPrefixes(directory);
    assert.equal(groups.length, 1);
    assert.equal(groups[0][0], '014');
    assert.deepEqual([...groups[0][1]].sort(), ['014_second.sql', '14_first.sql']);
  });
});

describe('findMalformedMigrationNames', () => {
  it('returns no names for well-formed and non-SQL files', () => {
    const directory = makeFixture(['001_initial.sql', '20260926000001_init.sql', 'README.md']);
    assert.deepEqual(findMalformedMigrationNames(directory), []);
  });

  it('reports SQL files without a numeric prefix or with a bad separator, case, or extension', () => {
    const directory = makeFixture(['001_ok.sql', 'seed.sql', '002-dash.sql', '003_Upper.sql', '004_x.SQL']);
    assert.deepEqual(findMalformedMigrationNames(directory).sort(), [
      '002-dash.sql',
      '003_Upper.sql',
      '004_x.SQL',
      'seed.sql',
    ]);
  });
});

describe('checkMigrationNumbering', () => {
  function silenceConsoleError() {
    return mock.method(console, 'error', () => {});
  }

  afterEach(() => {
    mock.restoreAll();
  });

  it('passes for unique, well-formed migrations', () => {
    silenceConsoleError();
    assert.equal(checkMigrationNumbering(makeFixture(['001_a.sql', '002_b.sql'])), true);
  });

  it('fails for malformed filenames', () => {
    silenceConsoleError();
    assert.equal(checkMigrationNumbering(makeFixture(['001_a.sql', 'seed.sql'])), false);
  });

  it('fails for a new duplicate prefix', () => {
    silenceConsoleError();
    assert.equal(checkMigrationNumbering(makeFixture(['014_a.sql', '014_b.sql'])), false);
  });

  it('allows the grandfathered legacy prefix collisions', () => {
    silenceConsoleError();
    const directory = makeFixture(['007_secure_token_storage.sql', '007_field_encryption_stripe.sql']);
    assert.deepEqual(findNewDuplicateMigrationPrefixes(directory), []);
    assert.equal(checkMigrationNumbering(directory), true);
  });

  it('fails when a new file is added to a grandfathered prefix', () => {
    silenceConsoleError();
    const directory = makeFixture([
      '007_secure_token_storage.sql',
      '007_field_encryption_stripe.sql',
      '007_new_change.sql',
    ]);
    assert.equal(findNewDuplicateMigrationPrefixes(directory).length, 1);
    assert.equal(checkMigrationNumbering(directory), false);
  });
});