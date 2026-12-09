import {
  RetentionCandidate,
  RetentionPolicy,
  selectRetention,
} from './backup-retention';

/** Zero counts unless a test sets them, so each test isolates the tier it is about. */
const policy = (overrides: Partial<RetentionPolicy> = {}): RetentionPolicy => ({
  dailyCount: 0,
  weeklyCount: 0,
  monthlyCount: 0,
  ...overrides,
});

const verified = (recoveryPoint: string): RetentionCandidate => ({
  recoveryPoint,
  verified: true,
});
const unknownRelease = (recoveryPoint: string): RetentionCandidate => ({
  recoveryPoint,
  verified: false,
});

describe('selectRetention (#2114)', () => {
  describe('calendar periods in Malaysia time', () => {
    it('splits days at Malaysian midnight, not UTC midnight', () => {
      // 23:59:59.999 on Fri 27 Nov in Malaysia, then 00:00:00 on Sat 28 Nov. UTC has them on the same day.
      const beforeMidnight = '20261127T155959999Z';
      const afterMidnight = '20261127T160000000Z';
      const selection = selectRetention(
        [verified(beforeMidnight), verified(afterMidnight)],
        policy({ dailyCount: 2 }),
      );
      expect(selection.keep.sort()).toEqual([beforeMidnight, afterMidnight]);
      expect(selection.expire).toEqual([]);
    });

    it('starts weeks on Monday, so Saturday and Sunday of one week share a week', () => {
      // Sat 28 Nov and Sun 29 Nov (Malaysia) are in the same Monday-start week; a Sunday start would split them.
      const saturday = '20261128T040000000Z';
      const sunday = '20261129T120000000Z';
      const selection = selectRetention(
        [verified(saturday), verified(sunday)],
        policy({ weeklyCount: 2 }),
      );
      expect(selection.keep).toEqual([sunday]);
      expect(selection.expire).toEqual([saturday]);
    });

    it('starts a new week on Monday in Malaysia time', () => {
      // Sun 29 Nov 20:00 and Mon 30 Nov 09:00 in Malaysia: the week turns over between them.
      const sunday = '20261129T120000000Z';
      const monday = '20261130T010000000Z';
      const selection = selectRetention(
        [verified(sunday), verified(monday)],
        policy({ weeklyCount: 2 }),
      );
      expect(selection.keep.sort()).toEqual([sunday, monday]);
    });

    it('starts a new month at Malaysian midnight on 1 December', () => {
      // 23:59 on 30 Nov and 00:00 on 1 Dec in Malaysia: two months, though UTC has one.
      const november = '20261130T155900000Z';
      const december = '20261130T160000000Z';
      const selection = selectRetention(
        [verified(november), verified(december)],
        policy({ monthlyCount: 2 }),
      );
      expect(selection.keep.sort()).toEqual([november, december]);
    });
  });

  describe('tiers', () => {
    it('keeps the newest Backup of each of the most recent days that hold one, skipping empty days', () => {
      const selection = selectRetention(
        [
          verified('20261120T020000000Z'),
          verified('20261125T020000000Z'),
          verified('20261125T100000000Z'),
          verified('20261126T020000000Z'),
          verified('20261126T100000000Z'),
        ],
        policy({ dailyCount: 3 }),
      );
      expect(selection.keep.sort()).toEqual([
        '20261120T020000000Z',
        '20261125T100000000Z',
        '20261126T100000000Z',
      ]);
      expect(selection.expire.sort()).toEqual([
        '20261125T020000000Z',
        '20261126T020000000Z',
      ]);
    });

    it('lets one Backup satisfy several tiers, and copies nothing', () => {
      const only = verified('20261128T040000000Z');
      const selection = selectRetention(
        [only],
        policy({ dailyCount: 7, weeklyCount: 4, monthlyCount: 3 }),
      );
      expect(selection).toEqual({ keep: [only.recoveryPoint], expire: [] });
    });

    it('expires Backups beyond every tier count', () => {
      const selection = selectRetention(
        [
          verified('20261101T020000000Z'),
          verified('20261102T020000000Z'),
          verified('20261103T020000000Z'),
        ],
        policy({ dailyCount: 1 }),
      );
      expect(selection.keep).toEqual(['20261103T020000000Z']);
      expect(selection.expire.sort()).toEqual([
        '20261101T020000000Z',
        '20261102T020000000Z',
      ]);
    });

    it('applies the default counts of 7 daily, 4 weekly and 3 monthly', () => {
      // Twelve consecutive days from Sun 1 Nov (Malaysia). Seven daily keeps 6 to 12 Nov. Weeks start on Monday,
      // so the Sunday 1 Nov is its own week, and the 2 to 8 Nov and 9 to 12 Nov weeks are the others. Keeping the
      // newest of each adds 1 Nov and 8 Nov. The month is a single period, so it adds nothing.
      const days = Array.from({ length: 12 }, (_, i) =>
        verified(`202611${String(i + 1).padStart(2, '0')}T020000000Z`),
      );
      const selection = selectRetention(
        days,
        policy({ dailyCount: 7, weeklyCount: 4, monthlyCount: 3 }),
      );
      expect(selection.keep).toEqual(
        [
          '20261101T020000000Z',
          '20261108T020000000Z',
          '20261106T020000000Z',
          '20261107T020000000Z',
          '20261109T020000000Z',
          '20261110T020000000Z',
          '20261111T020000000Z',
          '20261112T020000000Z',
        ].sort(),
      );
      expect(selection.expire.sort()).toEqual([
        '20261102T020000000Z',
        '20261103T020000000Z',
        '20261104T020000000Z',
        '20261105T020000000Z',
      ]);
    });
  });

  describe('the newest Verified Backup', () => {
    it('is always kept, however old it is', () => {
      const onlyBackup = verified('20190101T000000000Z');
      expect(selectRetention([onlyBackup], policy())).toEqual({
        keep: [onlyBackup.recoveryPoint],
        expire: [],
      });
    });

    it('is the newest Verified Backup, not the oldest, when several are kept by no tier', () => {
      const older = verified('20190101T000000000Z');
      const newer = verified('20190102T000000000Z');
      const selection = selectRetention([older, newer], policy());
      expect(selection.keep).toEqual([newer.recoveryPoint]);
      expect(selection.expire).toEqual([older.recoveryPoint]);
    });
  });

  describe('unknown-Release Backups', () => {
    it('never takes a tier slot from a Verified Backup', () => {
      // The newer unknown-Release Backup is in the same day as the Verified one. Both groups keep their own
      // newest, so the Verified one is kept and nothing displaces it.
      const verifiedOlder = verified('20261127T020000000Z');
      const unknownNewer = unknownRelease('20261127T100000000Z');
      const selection = selectRetention(
        [verifiedOlder, unknownNewer],
        policy({ dailyCount: 1 }),
      );
      expect(selection.keep.sort()).toEqual(
        [verifiedOlder.recoveryPoint, unknownNewer.recoveryPoint].sort(),
      );
    });

    it('is expired by the same tiers as any overflow', () => {
      const selection = selectRetention(
        [
          unknownRelease('20261101T020000000Z'),
          unknownRelease('20261102T020000000Z'),
        ],
        policy({ dailyCount: 1 }),
      );
      expect(selection.keep).toEqual(['20261102T020000000Z']);
      expect(selection.expire).toEqual(['20261101T020000000Z']);
    });

    it('does not protect an unknown-Release Backup as though it were the newest Verified Backup', () => {
      const verifiedOld = verified('20190101T000000000Z');
      const unknownNew = unknownRelease('20261128T020000000Z');
      const selection = selectRetention([verifiedOld, unknownNew], policy());
      expect(selection.keep).toEqual([verifiedOld.recoveryPoint]);
      expect(selection.expire).toEqual([unknownNew.recoveryPoint]);
    });
  });

  it('keeps nothing and expires nothing for an empty listing', () => {
    expect(selectRetention([], policy({ dailyCount: 7 }))).toEqual({
      keep: [],
      expire: [],
    });
  });
});
