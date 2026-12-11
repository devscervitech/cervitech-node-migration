import { describe, expect, it } from 'vitest';
import { latestActivity, latestByUser } from '../../scripts/lib/lastSeenEvidence';

const NOW = new Date('2026-12-11T09:00:00Z');
const d = (iso: string) => new Date(iso);

describe('latestActivity', () => {
  it('picks the newest valid date across sources', () => {
    expect(
      latestActivity([d('2026-01-01T00:00:00Z'), d('2026-12-01T00:00:00Z'), d('2026-06-01T00:00:00Z')], NOW)
    ).toEqual(d('2026-12-01T00:00:00Z'));
  });

  it('ignores missing, null, non-date and invalid values', () => {
    expect(latestActivity([undefined, null, 'yesterday', 42, new Date('nope'), d('2026-03-01T00:00:00Z')], NOW)).toEqual(
      d('2026-03-01T00:00:00Z')
    );
  });

  it('returns null when there is no evidence at all', () => {
    expect(latestActivity([undefined, null, new Date('nope')], NOW)).toBeNull();
    expect(latestActivity([], NOW)).toBeNull();
  });

  it('clamps a future date to now (safe direction: treated as active, never emailed blind)', () => {
    expect(latestActivity([d('2099-01-01T00:00:00Z'), d('2026-01-01T00:00:00Z')], NOW)).toEqual(NOW);
  });
});

describe('latestByUser', () => {
  it('keys valid group rows by stringified id and drops unusable rows', () => {
    const map = latestByUser([
      { _id: 'u1', last: d('2026-05-01T00:00:00Z') },
      { _id: null, last: d('2026-05-02T00:00:00Z') },
      { _id: 'u2', last: null },
      { _id: 'u3', last: new Date('nope') },
      { _id: { toString: () => 'u4' }, last: d('2026-05-04T00:00:00Z') },
    ]);
    expect([...map.keys()].sort()).toEqual(['u1', 'u4']);
    expect(map.get('u1')).toEqual(d('2026-05-01T00:00:00Z'));
  });
});
