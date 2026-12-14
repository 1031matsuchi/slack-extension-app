import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  buildGoogleEventResource,
  createCalendarClient,
  DEFAULT_GOOGLE_API_TIMEOUT_MS,
  deleteEvent,
  deleteWorkspaceCalendar,
  extractKeywordsFromTitle,
  fetchCalendarInfo,
  findSimilarEvents,
  formatJstDateString,
  getEventsForDateByCalendarIds,
  getRegistrationCalendars,
  getReminderCalendars,
  getUpcomingEvents,
  getWorkspaceCalendarRows,
  insertEvent,
  resolveGoogleApiTimeoutMs,
  shiftJstDateString,
  sortCalendarEvents,
  upsertWorkspaceCalendar,
} from '../../lib/google-calendar.js';

describe('google-calendar', () => {
  it('should return null from createCalendarClient when env vars are missing or placeholders', () => {
    assert.strictEqual(createCalendarClient({}), null);
    assert.strictEqual(
      createCalendarClient({
        GOOGLE_SERVICE_ACCOUNT_EMAIL: 'YOUR_SERVICE_ACCOUNT_EMAIL',
        GOOGLE_PRIVATE_KEY: 'YOUR_GOOGLE_PRIVATE_KEY',
      }),
      null,
    );
  });

  it('should create Google Calendar client when valid credentials are provided', () => {
    const client = createCalendarClient({
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'bot@example.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nFAKEKEY\\n-----END PRIVATE KEY-----',
    });
    assert.ok(client);
    assert.ok(client.events);
  });

  it('should build all-day event resource with exclusive end date (+1 day)', () => {
    const resource = buildGoogleEventResource({
      title: '入学式',
      allDay: true,
      date: '2026-04-01',
      description: '講堂にて開催',
    });

    assert.deepEqual(resource, {
      summary: '入学式',
      description: '講堂にて開催',
      start: { date: '2026-04-01' },
      end: { date: '2026-04-02' },
    });
  });

  it('should build timed event resource with default 1 hour duration when endDateTime is omitted', () => {
    const resource = buildGoogleEventResource({
      title: '定例MTG',
      allDay: false,
      startDateTime: '2026-11-15T14:00:00+09:00',
    });

    assert.strictEqual(resource.summary, '定例MTG');
    assert.strictEqual(resource.start.dateTime, '2026-11-15T14:00:00+09:00');
    assert.strictEqual(resource.start.timeZone, 'Asia/Tokyo');
    assert.ok(resource.end.dateTime);
  });

  it('should include location and description in a timed event resource', () => {
    const resource = buildGoogleEventResource({
      title: 'ダンスバトル',
      allDay: false,
      startDateTime: '2026-11-28T12:00:00+09:00',
      endDateTime: '2026-11-28T13:00:00+09:00',
      location: '公民館',
      description: '持ち物：上履き',
    });

    assert.strictEqual(resource.location, '公民館');
    assert.strictEqual(resource.description, '持ち物：上履き');
  });

  it('should include location in an all-day event resource and omit it when not provided', () => {
    const withLocation = buildGoogleEventResource({
      title: '文化祭',
      allDay: true,
      date: '2026-12-01',
      location: '体育館',
    });
    assert.strictEqual(withLocation.location, '体育館');

    const withoutLocation = buildGoogleEventResource({
      title: '文化祭',
      allDay: true,
      date: '2026-12-01',
    });
    assert.strictEqual(withoutLocation.location, undefined);
  });

  it('should insert single event using workspace calendar config', async () => {
    const insertMock = mock.fn(async (params) => ({
      data: { id: 'evt_1', summary: params.requestBody.summary, htmlLink: 'https://calendar.google.com/event?eid=1' },
    }));
    const fakeCalendar = { events: { insert: insertMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const result = await insertEvent(
      'T100',
      { title: '締め切り', allDay: true, date: '2026-11-20' },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    assert.strictEqual(result.id, 'evt_1');
    assert.strictEqual(insertMock.mock.callCount(), 1);
    assert.strictEqual(insertMock.mock.calls[0].arguments[0].calendarId, 'team-cal@group.calendar.google.com');
  });

  it('should resolve Google API timeout from env or default', () => {
    assert.strictEqual(DEFAULT_GOOGLE_API_TIMEOUT_MS, 20000);
    assert.strictEqual(resolveGoogleApiTimeoutMs({}), 20000);
    assert.strictEqual(resolveGoogleApiTimeoutMs({ GOOGLE_API_TIMEOUT_MS: '5000' }), 5000);
    assert.strictEqual(resolveGoogleApiTimeoutMs({ GOOGLE_API_TIMEOUT_MS: 'not-a-number' }), 20000);
    assert.strictEqual(resolveGoogleApiTimeoutMs({ GOOGLE_API_TIMEOUT_MS: '0' }), 20000);
  });

  it('should throw friendly error when calendar is not shared (403/404)', async () => {
    const fakeCalendar = {
      events: {
        insert: mock.fn(async () => {
          const err = new Error('Not Found');
          err.code = 404;
          throw err;
        }),
      },
    };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({ workspaceId: 'T100', googleCalendarId: 'missing-cal@gmail.com' })),
      },
    };

    await assert.rejects(
      () =>
        insertEvent(
          'T100',
          { title: 'テスト', allDay: true, date: '2026-11-20' },
          { calendarClient: fakeCalendar, prismaClient: fakePrisma },
        ),
      /サービスアカウントに編集権限で共有されているか/,
    );
  });

  it('should translate a Google API timeout into a Japanese error message', async () => {
    const fakeCalendar = {
      events: {
        insert: mock.fn(async () => {
          throw new Error('The operation was aborted due to timeout');
        }),
      },
    };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    await assert.rejects(
      () =>
        insertEvent(
          'T100',
          { title: 'テスト', allDay: true, date: '2026-11-20' },
          { calendarClient: fakeCalendar, prismaClient: fakePrisma },
        ),
      /Google カレンダーへの通信がタイムアウトしました/,
    );
  });

  it('should fetch upcoming events for target date in JST', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [{ id: 'e1', summary: '朝礼' }],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({ workspaceId: 'T300', googleCalendarId: 'cal300@gmail.com' })),
      },
    };

    const events = await getUpcomingEvents('T300', '2026-11-13T10:00:00+09:00', {
      calendarClient: fakeCalendar,
      prismaClient: fakePrisma,
    });

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].summary, '朝礼');
    const listArgs = listMock.mock.calls[0].arguments[0];
    assert.strictEqual(listArgs.timeMin, '2026-11-13T00:00:00+09:00');
    assert.strictEqual(listArgs.timeMax, '2026-11-13T23:59:59+09:00');
  });

  it('should insert an event into the specified calendar when googleCalendarId is given', async () => {
    const insertMock = mock.fn(async (params) => ({
      data: { id: 'evt_9', summary: params.requestBody.summary },
    }));
    const fakeCalendar = { events: { insert: insertMock } };
    // 既定設定が無くても上書き指定があれば登録できること
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => null),
      },
    };

    const result = await insertEvent(
      'T100',
      { title: '締め切り', allDay: true, date: '2026-11-20' },
      {
        calendarClient: fakeCalendar,
        prismaClient: fakePrisma,
        googleCalendarId: 'other-cal@group.calendar.google.com',
      },
    );

    assert.strictEqual(result.id, 'evt_9');
    assert.strictEqual(insertMock.mock.calls[0].arguments[0].calendarId, 'other-cal@group.calendar.google.com');
    assert.strictEqual(fakePrisma.workspaceCalendarConfig.findUnique.mock.callCount(), 0);
  });

  it('should delete an event from the specified calendar', async () => {
    const deleteMock = mock.fn(async () => ({ data: {} }));
    const fakeCalendar = { events: { delete: deleteMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const result = await deleteEvent('T100', 'evt_1', {
      calendarClient: fakeCalendar,
      prismaClient: fakePrisma,
      googleCalendarId: 'team-cal@group.calendar.google.com',
    });

    assert.deepEqual(result, {});
    assert.strictEqual(deleteMock.mock.calls[0].arguments[0].calendarId, 'team-cal@group.calendar.google.com');
    assert.strictEqual(deleteMock.mock.calls[0].arguments[0].eventId, 'evt_1');
  });

  it('should find overlapping events with the same title', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: 'ダンスバトル',
            start: { dateTime: '2026-11-28T12:00:00+09:00' },
            end: { dateTime: '2026-11-28T13:00:00+09:00' },
          },
          {
            id: 'other_1',
            summary: '別の会議',
            start: { dateTime: '2026-11-28T12:00:00+09:00' },
            end: { dateTime: '2026-11-28T13:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: 'ダンスバトル',
        allDay: false,
        startDateTime: '2026-11-28T12:00:00+09:00',
        endDateTime: '2026-11-28T13:00:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    // 完全一致（old_1）を先頭、同時間帯の別タイトル（other_1）を2番目に返す
    assert.strictEqual(similar.length, 2);
    assert.strictEqual(similar[0].id, 'old_1');
    assert.strictEqual(similar[0].title, 'ダンスバトル');
    assert.strictEqual(similar[0].isExactMatch, true);
    // 完全一致の場合は matchedKeywords は空（キーワード注記を付けない）
    assert.deepEqual(similar[0].matchedKeywords, []);
    assert.strictEqual(similar[1].id, 'other_1');
    assert.strictEqual(similar[1].isExactMatch, false);
    assert.strictEqual(similar[1].isTimeOverlap, true);
    const listArgs = listMock.mock.calls[0].arguments[0];
    // 検索範囲は新規予定の開始の前後2日（キーワード一致も見るため）
    assert.strictEqual(listArgs.timeMin, '2026-11-26T03:00:00.000Z');
    assert.strictEqual(listArgs.timeMax, '2026-11-30T04:00:00.000Z');
  });

  it('should match titles ignoring full-width differences and return nothing when titles differ', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: 'ダンスバトル ',
            start: { dateTime: '2026-11-28T12:00:00+09:00' },
            end: { dateTime: '2026-11-28T13:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const matched = await findSimilarEvents(
      'T100',
      {
        title: 'ダンスバトル',
        allDay: false,
        startDateTime: '2026-11-28T12:00:00+09:00',
        endDateTime: '2026-11-28T13:00:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );
    assert.strictEqual(matched.length, 1);
    assert.strictEqual(matched[0].isExactMatch, true);

    // 同じ時間帯でタイトルが異なる予定は「完全一致ではない確認対象（時間重複）」として検出する
    const timeOverlapped = await findSimilarEvents(
      'T100',
      {
        title: '別の会議',
        allDay: false,
        startDateTime: '2026-11-28T12:00:00+09:00',
        endDateTime: '2026-11-28T13:00:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );
    assert.strictEqual(timeOverlapped.length, 1);
    assert.strictEqual(timeOverlapped[0].isExactMatch, false);
    assert.strictEqual(timeOverlapped[0].isTimeOverlap, true);

    // 時間帯もタイトル・キーワードも重ならない予定は検出しない
    const notMatched = await findSimilarEvents(
      'T100',
      {
        title: '別の会議',
        allDay: false,
        startDateTime: '2026-11-28T14:00:00+09:00',
        endDateTime: '2026-11-28T15:00:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );
    assert.strictEqual(notMatched.length, 0);
  });

  it('should search the whole day for all-day events', async () => {
    const listMock = mock.fn(async () => ({ data: { items: [] } }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    await findSimilarEvents(
      'T100',
      { title: '文化祭', allDay: true, date: '2026-12-01' },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    const listArgs = listMock.mock.calls[0].arguments[0];
    // 終日予定も前後2日まで検索範囲に入る
    assert.strictEqual(listArgs.timeMin, '2026-11-28T15:00:00.000Z');
    assert.strictEqual(listArgs.timeMax, '2026-12-03T15:00:00.000Z');
  });

  it('should match events by keyword within two days even when the time does not overlap', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: '忘年会 打ち上げ',
            start: { dateTime: '2026-11-30T18:00:00+09:00' },
            end: { dateTime: '2026-11-30T20:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: '忘年会',
        keywords: ['忘年会'],
        allDay: false,
        startDateTime: '2026-11-29T16:30:00+09:00',
        endDateTime: '2026-11-29T18:30:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    assert.strictEqual(similar.length, 1);
    assert.strictEqual(similar[0].id, 'old_1');
    assert.deepEqual(similar[0].matchedKeywords, ['忘年会']);
  });

  it('should not match by keyword when the event is more than two days away', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: '忘年会 打ち上げ',
            start: { dateTime: '2026-12-02T18:00:00+09:00' },
            end: { dateTime: '2026-12-02T20:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: '忘年会',
        keywords: ['忘年会'],
        allDay: false,
        startDateTime: '2026-11-29T16:30:00+09:00',
        endDateTime: '2026-11-29T18:30:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    assert.strictEqual(similar.length, 0);
  });

  it('should fall back to title keywords when Gemini keywords are missing', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: '避難訓練',
            start: { dateTime: '2026-11-29T10:00:00+09:00' },
            end: { dateTime: '2026-11-29T11:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    // keywords が無い場合でもタイトルから切り出した「避難訓練」で一致する
    const similar = await findSimilarEvents(
      'T100',
      {
        title: '避難訓練 体育館',
        allDay: false,
        startDateTime: '2026-11-29T14:00:00+09:00',
        endDateTime: '2026-11-29T15:00:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    assert.strictEqual(similar.length, 1);
    assert.deepEqual(similar[0].matchedKeywords, ['避難訓練']);
  });

  it('should not match when keywords differ even within two days', async () => {
    const listMock = mock.fn(async () => ({
      data: {
        items: [
          {
            id: 'old_1',
            summary: '新年会',
            start: { dateTime: '2026-11-30T18:00:00+09:00' },
            end: { dateTime: '2026-11-30T20:00:00+09:00' },
          },
        ],
      },
    }));
    const fakeCalendar = { events: { list: listMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: '忘年会',
        keywords: ['忘年会'],
        allDay: false,
        startDateTime: '2026-11-29T16:30:00+09:00',
        endDateTime: '2026-11-29T18:30:00+09:00',
      },
      { calendarClient: fakeCalendar, prismaClient: fakePrisma },
    );

    assert.strictEqual(similar.length, 0);
  });

  it('should extract keywords from a title, dropping numbers and single characters', () => {
    assert.deepEqual(extractKeywordsFromTitle('ダンスバトル'), ['ダンスバトル']);
    assert.deepEqual(extractKeywordsFromTitle('12/1 避難訓練'), ['避難訓練']);
    assert.deepEqual(extractKeywordsFromTitle('文化祭'), ['文化祭']);
    assert.deepEqual(extractKeywordsFromTitle(''), []);
    assert.deepEqual(extractKeywordsFromTitle(null), []);
  });

  it('should treat already-deleted events as success (404)', async () => {
    const deleteMock = mock.fn(async () => {
      const err = new Error('Not Found');
      err.code = 404;
      throw err;
    });
    const fakeCalendar = { events: { delete: deleteMock } };
    const fakePrisma = {
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'team-cal@group.calendar.google.com',
        })),
      },
    };

    const result = await deleteEvent('T100', 'evt_gone', {
      calendarClient: fakeCalendar,
      prismaClient: fakePrisma,
      googleCalendarId: 'team-cal@group.calendar.google.com',
    });

    assert.deepEqual(result, { alreadyDeleted: true });
  });

  it('should return only workspace_calendars rows without the legacy fallback', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
        ]),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'legacy@group.calendar.google.com',
        })),
      },
    };

    assert.deepEqual(await getWorkspaceCalendarRows('T100', fakePrisma), [
      {
        googleCalendarId: 'cal-a@group.calendar.google.com',
        label: '全体行事',
        isDefault: true,
      },
    ]);
    // 管理画面用の行取得では従来の単一設定は見に行かない
    assert.strictEqual(fakePrisma.workspaceCalendarConfig.findUnique.mock.callCount(), 0);
  });

  it('should return an empty list from getWorkspaceCalendarRows when the model is missing', async () => {
    assert.deepEqual(await getWorkspaceCalendarRows('T100', {}), []);
    assert.deepEqual(await getWorkspaceCalendarRows('T100', null), []);
  });

  it('should upsert a shared calendar and clear other defaults when set as default', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        updateMany: mock.fn(async () => ({ count: 1 })),
        upsert: mock.fn(async (params) => ({ id: 3, ...params.create })),
      },
    };

    const saved = await upsertWorkspaceCalendar(
      'T100',
      { googleCalendarId: 'new@group.calendar.google.com', label: '全体行事', isDefault: true },
      fakePrisma,
    );

    assert.strictEqual(saved.googleCalendarId, 'new@group.calendar.google.com');
    assert.strictEqual(fakePrisma.workspaceCalendar.updateMany.mock.callCount(), 1);
    assert.deepEqual(fakePrisma.workspaceCalendar.upsert.mock.calls[0].arguments[0].where, {
      appName_workspaceId_googleCalendarId: {
        appName: 'message-calendar-bot',
        workspaceId: 'T100',
        googleCalendarId: 'new@group.calendar.google.com',
      },
    });
  });

  it('should not touch other defaults when upserting a non-default shared calendar', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        updateMany: mock.fn(async () => ({ count: 0 })),
        upsert: mock.fn(async (params) => ({ id: 4, ...params.create })),
      },
    };

    await upsertWorkspaceCalendar(
      'T100',
      { googleCalendarId: 'sub@group.calendar.google.com', label: '部活', isDefault: false },
      fakePrisma,
    );

    assert.strictEqual(fakePrisma.workspaceCalendar.updateMany.mock.callCount(), 0);
  });

  it('should reject upserting a shared calendar without a label or calendar ID', async () => {
    const fakePrisma = { workspaceCalendar: { upsert: mock.fn(async () => ({})) } };

    await assert.rejects(
      upsertWorkspaceCalendar('T100', { googleCalendarId: 'x@group.calendar.google.com', label: '  ' }, fakePrisma),
      /表示名/,
    );
    await assert.rejects(
      upsertWorkspaceCalendar('T100', { googleCalendarId: '  ', label: '全体行事' }, fakePrisma),
      /カレンダーID/,
    );
    assert.strictEqual(fakePrisma.workspaceCalendar.upsert.mock.callCount(), 0);
  });

  it('should promote the oldest remaining calendar when the default is deleted', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findUnique: mock.fn(async () => ({
          id: 1,
          googleCalendarId: 'old@group.calendar.google.com',
          isDefault: true,
        })),
        deleteMany: mock.fn(async () => ({ count: 1 })),
        findFirst: mock.fn(async () => ({ id: 2, googleCalendarId: 'next@group.calendar.google.com' })),
        update: mock.fn(async (params) => ({ id: params.where.id, ...params.data })),
      },
    };

    assert.strictEqual(await deleteWorkspaceCalendar('T100', 'old@group.calendar.google.com', fakePrisma), 1);
    assert.strictEqual(fakePrisma.workspaceCalendar.update.mock.calls[0].arguments[0].where.id, 2);
    assert.strictEqual(fakePrisma.workspaceCalendar.update.mock.calls[0].arguments[0].data.isDefault, true);
  });

  it('should not promote anything when a non-default shared calendar is deleted', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findUnique: mock.fn(async () => ({
          id: 2,
          googleCalendarId: 'sub@group.calendar.google.com',
          isDefault: false,
        })),
        deleteMany: mock.fn(async () => ({ count: 1 })),
        findFirst: mock.fn(async () => ({ id: 1 })),
        update: mock.fn(async () => ({})),
      },
    };

    assert.strictEqual(await deleteWorkspaceCalendar('T100', 'sub@group.calendar.google.com', fakePrisma), 1);
    assert.strictEqual(fakePrisma.workspaceCalendar.findFirst.mock.callCount(), 0);
    assert.strictEqual(fakePrisma.workspaceCalendar.update.mock.callCount(), 0);
  });

  it('should return 0 when deleting a shared calendar without a database connection', async () => {
    assert.strictEqual(await deleteWorkspaceCalendar('T100', 'x@group.calendar.google.com', null), 0);
    assert.strictEqual(await deleteWorkspaceCalendar('T100', 'x@group.calendar.google.com', {}), 0);
  });

  it('should return shared workspace calendars for registration without a personal calendar', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        ]),
      },
    };

    // 個人カレンダー・旧単一設定へのフォールバックは無いため、共有カレンダーの行だけを返す
    const calendars = await getRegistrationCalendars('T100', fakePrisma);

    assert.deepEqual(calendars, [
      {
        googleCalendarId: 'shared@group.calendar.google.com',
        label: '全体行事',
        isDefault: true,
      },
    ]);
  });

  it('should return an empty list for registration when no shared calendar exists', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => []),
      },
    };

    // 共有カレンダーが無くても旧単一設定にはフォールバックしない
    assert.deepEqual(await getRegistrationCalendars('T100', fakePrisma), []);
  });

  it('should fetch calendar info when the service account can access it', async () => {
    const fakeCalendar = {
      calendars: {
        get: mock.fn(async () => ({
          data: { id: 'mine@group.calendar.google.com', summary: 'マイカレンダー', timeZone: 'Asia/Tokyo' },
        })),
      },
    };

    const info = await fetchCalendarInfo('mine@group.calendar.google.com', { calendarClient: fakeCalendar });

    assert.deepEqual(info, {
      id: 'mine@group.calendar.google.com',
      summary: 'マイカレンダー',
      timeZone: 'Asia/Tokyo',
    });
    assert.deepEqual(fakeCalendar.calendars.get.mock.calls[0].arguments[0], {
      calendarId: 'mine@group.calendar.google.com',
    });
  });

  it('should throw a friendly error when the calendar is not accessible', async () => {
    const fakeCalendar = {
      calendars: {
        get: mock.fn(async () => {
          const error = new Error('Not Found');
          error.code = 404;
          throw error;
        }),
      },
    };

    await assert.rejects(() => fetchCalendarInfo('nope@group.calendar.google.com', { calendarClient: fakeCalendar }), {
      message:
        'Google カレンダーへアクセスできません。カレンダーIDが正しいか、サービスアカウントに編集権限で共有されているか確認してください。',
    });
  });

  it('should throw when fetching calendar info without credentials', async () => {
    await assert.rejects(() => fetchCalendarInfo('mine@group.calendar.google.com', { env: {} }), {
      message: 'Google サービスアカウント認証情報が設定されていません。',
    });
  });

  it('should isolate calendars by appName across message-calendar-bot and calendar-reminder-bot', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        updateMany: mock.fn(async () => ({ count: 0 })),
        upsert: mock.fn(async (params) => ({ id: 10, ...params.create })),
        findMany: mock.fn(async ({ where }) => {
          if (where.appName === 'calendar-reminder-bot') {
            return [
              { googleCalendarId: 'rem-only@group.calendar.google.com', label: 'リマインド専用', isDefault: false },
            ];
          }
          return [{ googleCalendarId: 'reg-only@group.calendar.google.com', label: '予定追加専用', isDefault: true }];
        }),
      },
    };

    const saved = await upsertWorkspaceCalendar(
      'T100',
      {
        appName: 'calendar-reminder-bot',
        googleCalendarId: 'rem-only@group.calendar.google.com',
        label: 'リマインド専用',
        isDefault: false,
      },
      fakePrisma,
    );
    assert.strictEqual(saved.appName, 'calendar-reminder-bot');
    assert.deepEqual(fakePrisma.workspaceCalendar.upsert.mock.calls[0].arguments[0].where, {
      appName_workspaceId_googleCalendarId: {
        appName: 'calendar-reminder-bot',
        workspaceId: 'T100',
        googleCalendarId: 'rem-only@group.calendar.google.com',
      },
    });

    const regCalendars = await getRegistrationCalendars('T100', fakePrisma);
    assert.deepEqual(
      regCalendars.map((c) => c.googleCalendarId),
      ['reg-only@group.calendar.google.com'],
    );

    const remCalendars = await getReminderCalendars('T100', fakePrisma);
    assert.deepEqual(
      remCalendars.map((c) => c.googleCalendarId),
      ['rem-only@group.calendar.google.com'],
    );
  });

  it('should fall back to legacy WorkspaceCalendarConfig in getReminderCalendars only when no reminder calendar rows exist', async () => {
    const emptyRowsPrisma = {
      workspaceCalendar: { findMany: mock.fn(async () => []) },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'legacy@group.calendar.google.com',
        })),
      },
    };
    const fallback = await getReminderCalendars('T100', emptyRowsPrisma);
    assert.strictEqual(fallback.length, 1);
    assert.strictEqual(fallback[0].googleCalendarId, 'legacy@group.calendar.google.com');

    // calendar-reminder-bot 専用の行が1件以上ある場合は旧設定へフォールバックしない
    const registeredPrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          {
            googleCalendarId: 'rem@group.calendar.google.com',
            label: 'リマインド用',
            isDefault: false,
          },
        ]),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'legacy@group.calendar.google.com',
        })),
      },
    };
    const registeredResult = await getReminderCalendars('T100', registeredPrisma);
    assert.strictEqual(registeredResult.length, 1);
    assert.strictEqual(registeredResult[0].googleCalendarId, 'rem@group.calendar.google.com');
    assert.strictEqual(registeredPrisma.workspaceCalendarConfig.findUnique.mock.callCount(), 0);
  });

  it('should aggregate events across multiple calendars, sort all-day first then by startTime, and isolate single calendar failures', async () => {
    const listMock = mock.fn(async ({ calendarId }) => {
      if (calendarId === 'broken@group.calendar.google.com') {
        const err = new Error('Not Found');
        err.code = 404;
        throw err;
      }
      if (calendarId === 'cal-1@group.calendar.google.com') {
        return {
          data: {
            items: [
              { id: 'e2', summary: '午後会議', start: { dateTime: '2026-12-08T14:00:00+09:00' } },
              { id: 'e1', summary: '創立記念日', start: { date: '2026-12-08' } },
            ],
          },
        };
      }
      return {
        data: {
          items: [{ id: 'e3', summary: '朝礼', start: { dateTime: '2026-12-08T08:30:00+09:00' } }],
        },
      };
    });

    const result = await getEventsForDateByCalendarIds(
      [
        { googleCalendarId: 'cal-1@group.calendar.google.com', label: '全体行事' },
        { googleCalendarId: 'broken@group.calendar.google.com', label: '権限切れ' },
        { googleCalendarId: 'cal-2@group.calendar.google.com', label: '職員室' },
      ],
      '2026-12-08',
      { calendarClient: { events: { list: listMock } } },
    );

    assert.strictEqual(result.errors.length, 1);
    assert.strictEqual(result.errors[0].label, '権限切れ');
    assert.deepEqual(
      result.events.map((e) => `${e.summary}:${e.calendarLabel}`),
      ['創立記念日:全体行事', '朝礼:職員室', '午後会議:全体行事'],
    );
  });

  it('should format and shift JST dates accurately across month boundaries', () => {
    assert.strictEqual(formatJstDateString('2026-12-08'), '2026-12-08');
    assert.strictEqual(formatJstDateString('2026-12-08T16:00:00Z'), '2026-12-09');
    assert.throws(() => formatJstDateString('2026年12月9日（水）'), /無効な日付が指定されました/);
    assert.throws(() => formatJstDateString(new Date('invalid')), /無効な日付が指定されました/);
    assert.strictEqual(shiftJstDateString('2026-12-01', -1), '2026-11-30');
    assert.strictEqual(shiftJstDateString('2026-12-31', 1), '2027-01-01');
    assert.deepEqual(sortCalendarEvents(null), []);
  });

  it('should mark exact title and time match as isExactMatch and never miss it behind 3 earlier keyword matches', async () => {
    const fakeCalendar = {
      events: {
        list: mock.fn(async () => ({
          data: {
            items: [
              {
                id: 'kw-1',
                summary: 'ラーメン 準備1',
                start: { dateTime: '2026-12-23T10:00:00+09:00' },
                end: { dateTime: '2026-12-23T11:00:00+09:00' },
              },
              {
                id: 'kw-2',
                summary: 'ラーメン 準備2',
                start: { dateTime: '2026-12-24T10:00:00+09:00' },
                end: { dateTime: '2026-12-24T11:00:00+09:00' },
              },
              {
                id: 'kw-3',
                summary: 'ラーメン 準備3',
                start: { dateTime: '2026-12-24T15:00:00+09:00' },
                end: { dateTime: '2026-12-24T16:00:00+09:00' },
              },
              {
                id: 'exact-1',
                summary: '丸源ラーメン',
                start: { dateTime: '2026-12-25T19:00:00+09:00' },
                end: { dateTime: '2026-12-25T20:00:00+09:00' },
                htmlLink: 'https://calendar.google.com/event?eid=exact-1',
              },
            ],
          },
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: '丸源ラーメン',
        allDay: false,
        startDateTime: '2026-12-25T19:00:00+09:00',
        endDateTime: '2026-12-25T20:00:00+09:00',
        keywords: ['ラーメン'],
      },
      { calendarClient: fakeCalendar, googleCalendarId: 'cal@group.calendar.google.com' },
    );

    assert.strictEqual(similar.length, 3);
    assert.strictEqual(similar[0].id, 'exact-1');
    assert.strictEqual(similar[0].isExactMatch, true);
    assert.strictEqual(similar[1].isExactMatch, false);
  });

  it('should convert inclusive endDate to exclusive (+1 day) for multi-day all-day events', () => {
    const resource = buildGoogleEventResource({
      title: '冬休み合宿',
      allDay: true,
      date: '2026-12-20',
      endDate: '2026-12-25',
    });

    assert.deepEqual(resource.start, { date: '2026-12-20' });
    assert.deepEqual(resource.end, { date: '2026-12-26' });
  });

  it('should detect exact match and mid-range overlap for multi-day all-day events', async () => {
    const fakeCalendar = {
      events: {
        list: mock.fn(async () => ({
          data: {
            items: [
              {
                id: 'multi-exact',
                summary: '冬休み合宿',
                start: { date: '2026-12-20' },
                end: { date: '2026-12-26' },
              },
              {
                id: 'mid-event',
                summary: '別会議',
                start: { dateTime: '2026-12-22T10:00:00+09:00' },
                end: { dateTime: '2026-12-22T11:00:00+09:00' },
              },
            ],
          },
        })),
      },
    };

    const similar = await findSimilarEvents(
      'T100',
      {
        title: '冬休み合宿',
        allDay: true,
        date: '2026-12-20',
        endDate: '2026-12-25',
      },
      { calendarClient: fakeCalendar, googleCalendarId: 'cal@group.calendar.google.com' },
    );

    assert.strictEqual(similar.length, 2);
    assert.strictEqual(similar[0].id, 'multi-exact');
    assert.strictEqual(similar[0].isExactMatch, true);
    assert.strictEqual(similar[1].id, 'mid-event');
    assert.strictEqual(similar[1].isExactMatch, false);
    assert.strictEqual(similar[1].isTimeOverlap, true);
  });
});
