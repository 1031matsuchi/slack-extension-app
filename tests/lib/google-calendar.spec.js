import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  buildGoogleEventResource,
  createCalendarClient,
  deleteEvent,
  deleteUserCalendar,
  fetchCalendarInfo,
  findSimilarEvents,
  findUserCalendarByCalendarId,
  getRegistrationCalendars,
  getUpcomingEvents,
  getUserCalendar,
  getWorkspaceCalendars,
  insertEvent,
  upsertUserCalendar,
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

    assert.strictEqual(similar.length, 1);
    assert.strictEqual(similar[0].id, 'old_1');
    assert.strictEqual(similar[0].title, 'ダンスバトル');
    const listArgs = listMock.mock.calls[0].arguments[0];
    assert.strictEqual(listArgs.timeMin, '2026-11-28T12:00:00+09:00');
    assert.strictEqual(listArgs.timeMax, '2026-11-28T13:00:00+09:00');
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

    const notMatched = await findSimilarEvents(
      'T100',
      {
        title: 'ダンスバトルの練習',
        allDay: false,
        startDateTime: '2026-11-28T12:00:00+09:00',
        endDateTime: '2026-11-28T13:00:00+09:00',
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
    assert.strictEqual(listArgs.timeMin, '2026-12-01T00:00:00+09:00');
    assert.strictEqual(listArgs.timeMax, '2026-12-02T00:00:00+09:00');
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

  it('should return workspace_calendars rows ordered with the default first', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
          { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
        ]),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'legacy@group.calendar.google.com',
        })),
      },
    };

    const calendars = await getWorkspaceCalendars('T100', fakePrisma);

    assert.strictEqual(calendars.length, 2);
    assert.strictEqual(calendars[0].label, '全体行事');
    // 新テーブルに登録がある場合は従来の単一設定は使わない
    assert.strictEqual(fakePrisma.workspaceCalendarConfig.findUnique.mock.callCount(), 0);
  });

  it('should fall back to the legacy single calendar config when no rows exist', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => []),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          googleCalendarId: 'legacy@group.calendar.google.com',
        })),
      },
    };

    const calendars = await getWorkspaceCalendars('T100', fakePrisma);

    assert.deepEqual(calendars, [
      { googleCalendarId: 'legacy@group.calendar.google.com', label: '既定のカレンダー', isDefault: true },
    ]);
  });

  it('should return an empty list when no calendar is configured', async () => {
    const fakePrisma = {
      workspaceCalendar: {
        findMany: mock.fn(async () => []),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => null),
      },
    };

    assert.deepEqual(await getWorkspaceCalendars('T100', fakePrisma), []);
  });

  it('should return the personal calendar for a user who registered one', async () => {
    const fakePrisma = {
      userCalendar: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          userId: 'U1',
          googleCalendarId: 'mine@group.calendar.google.com',
          label: 'マイカレンダー',
        })),
      },
    };

    assert.deepEqual(await getUserCalendar('T100', 'U1', fakePrisma), {
      googleCalendarId: 'mine@group.calendar.google.com',
      label: 'マイカレンダー',
      isDefault: true,
    });
    assert.deepEqual(fakePrisma.userCalendar.findUnique.mock.calls[0].arguments[0], {
      where: { workspaceId_userId: { workspaceId: 'T100', userId: 'U1' } },
    });
  });

  it('should return null when the user has no personal calendar', async () => {
    const fakePrisma = {
      userCalendar: {
        findUnique: mock.fn(async () => null),
      },
    };

    assert.strictEqual(await getUserCalendar('T100', 'U1', fakePrisma), null);
  });

  it('should return null when the Prisma client has no userCalendar model', async () => {
    assert.strictEqual(await getUserCalendar('T100', 'U1', {}), null);
    assert.strictEqual(await getUserCalendar('T100', 'U1', null), null);
  });

  it('should prefer the personal calendar over workspace calendars', async () => {
    const fakePrisma = {
      userCalendar: {
        findUnique: mock.fn(async () => ({
          workspaceId: 'T100',
          userId: 'U1',
          googleCalendarId: 'mine@group.calendar.google.com',
          label: 'マイカレンダー',
        })),
      },
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        ]),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => null),
      },
    };

    const calendars = await getRegistrationCalendars('T100', 'U1', fakePrisma);

    assert.deepEqual(calendars, [
      { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー', isDefault: true },
    ]);
    // 個人カレンダーがある場合はワークスペースのカレンダー一覧は見に行かない
    assert.strictEqual(fakePrisma.workspaceCalendar.findMany.mock.callCount(), 0);
  });

  it('should fall back to workspace calendars when the user has no personal calendar', async () => {
    const fakePrisma = {
      userCalendar: {
        findUnique: mock.fn(async () => null),
      },
      workspaceCalendar: {
        findMany: mock.fn(async () => [
          { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        ]),
      },
      workspaceCalendarConfig: {
        findUnique: mock.fn(async () => null),
      },
    };

    const calendars = await getRegistrationCalendars('T100', 'U1', fakePrisma);

    assert.deepEqual(calendars, [
      { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    ]);
  });

  it('should find a user calendar registration by calendar ID', async () => {
    const fakePrisma = {
      userCalendar: {
        findFirst: mock.fn(async () => ({
          workspaceId: 'T100',
          userId: 'U2',
          googleCalendarId: 'taken@group.calendar.google.com',
          label: 'マイカレンダー',
        })),
      },
    };

    const row = await findUserCalendarByCalendarId('T100', 'taken@group.calendar.google.com', fakePrisma);

    assert.strictEqual(row.userId, 'U2');
  });

  it('should upsert a personal calendar with a default label when the label is empty', async () => {
    const upsertMock = mock.fn(async (args) => ({ id: 1, ...args.create }));
    const fakePrisma = { userCalendar: { upsert: upsertMock } };

    const row = await upsertUserCalendar(
      'T100',
      'U1',
      { googleCalendarId: '  mine@group.calendar.google.com ', label: '   ' },
      fakePrisma,
    );

    assert.strictEqual(row.label, 'マイカレンダー');
    assert.strictEqual(row.googleCalendarId, 'mine@group.calendar.google.com');
    assert.deepEqual(upsertMock.mock.calls[0].arguments[0].where, {
      workspaceId_userId: { workspaceId: 'T100', userId: 'U1' },
    });
  });

  it('should throw a clear error when the Prisma client has no userCalendar model', async () => {
    await assert.rejects(() => upsertUserCalendar('T100', 'U1', { googleCalendarId: 'mine@group.calendar.google.com' }, {}), {
      message: /prisma generate/,
    });
  });

  it('should throw when upserting a personal calendar without a calendar ID', async () => {
    const fakePrisma = { userCalendar: { upsert: mock.fn(async () => ({})) } };

    await assert.rejects(() => upsertUserCalendar('T100', 'U1', { googleCalendarId: '  ' }, fakePrisma), {
      message: 'Google カレンダーIDが指定されていません。',
    });
  });

  it('should delete a personal calendar registration and return the count', async () => {
    const fakePrisma = {
      userCalendar: {
        deleteMany: mock.fn(async () => ({ count: 1 })),
      },
    };

    assert.strictEqual(await deleteUserCalendar('T100', 'U1', fakePrisma), 1);
    assert.deepEqual(fakePrisma.userCalendar.deleteMany.mock.calls[0].arguments[0], {
      where: { workspaceId: 'T100', userId: 'U1' },
    });
  });

  it('should return 0 when deleting a personal calendar without a client', async () => {
    assert.strictEqual(await deleteUserCalendar('T100', 'U1', null), 0);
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
});
