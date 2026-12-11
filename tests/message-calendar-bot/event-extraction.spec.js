import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildExtractionPrompt,
  extractEventFromText,
  extractEventsFromText,
  extractMessageText,
  formatEventSummary,
  normalizeExtractedEvent,
} from '../../apps/message-calendar-bot/services/event-extraction.js';

describe('message-calendar-bot event extraction', () => {
  it('should include the reference date in the extraction prompt', () => {
    const prompt = buildExtractionPrompt('明日15時から会議', new Date('2026-11-27T10:00:00+09:00'));

    assert.match(prompt, /2026-11-27/);
    assert.match(prompt, /明日/);
    assert.match(prompt, /{"hasEvent": false}/);
  });

  it('should instruct Gemini to use the stated date and time verbatim', () => {
    const prompt = buildExtractionPrompt(
      '11/28日 12時~13時 ダンスバトル 場所：公民館',
      new Date('2026-11-27T10:00:00+09:00'),
    );

    assert.match(prompt, /そのまま使ってください/);
    assert.match(prompt, /30 分を足したり/);
    assert.match(prompt, /2026-11-28T12:00:00\+09:00/);
    assert.match(prompt, /ダンスバトル/);
    // プロンプト中の日付の例はすべて具体例（11/28）に統一し、別の日付が漏れないようにする
    assert.doesNotMatch(prompt, /2026-12-01/);
  });

  it('should normalize an all-day event', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '文化祭',
      allDay: true,
      date: '2026-12-01',
      startDateTime: null,
      endDateTime: null,
      location: '体育館',
      description: null,
    });

    assert.deepEqual(result, {
      hasEvent: true,
      title: '文化祭',
      allDay: true,
      date: '2026-12-01',
      endDate: null,
      startDateTime: null,
      endDateTime: null,
      location: '体育館',
      description: null,
      keywords: [],
    });
  });

  it('should normalize keywords from the extraction result', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '避難訓練',
      allDay: true,
      date: '2026-12-01',
      startDateTime: null,
      endDateTime: null,
      location: '体育館',
      description: null,
      keywords: ['避難訓練', ' 体育館 ', '避難訓練', '', 42, '体育館'],
    });

    // 空文字・非文字列・重複を除き、正規化して返す
    assert.deepEqual(result.keywords, ['避難訓練', '体育館']);
  });

  it('should default keywords to an empty array when missing', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '文化祭',
      allDay: true,
      date: '2026-12-01',
      startDateTime: null,
      endDateTime: null,
      location: null,
      description: null,
    });

    assert.deepEqual(result.keywords, []);
  });

  it('should ask Gemini for proper-noun keywords in the extraction prompt', () => {
    const prompt = buildExtractionPrompt('12/1 避難訓練 体育館', new Date('2026-11-27T10:00:00+09:00'));

    assert.match(prompt, /固有名詞的なキーワード/);
    assert.match(prompt, /"keywords": \["ダンスバトル"\]/);
  });

  it('should default the end time to one hour after the start when omitted', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '定例MTG',
      allDay: false,
      date: null,
      startDateTime: '2026-12-01T15:00:00+09:00',
      endDateTime: null,
      location: null,
      description: null,
    });

    assert.strictEqual(result.allDay, false);
    assert.strictEqual(result.endDateTime, new Date('2026-12-01T16:00:00+09:00').toISOString());
  });

  it('should fix an end time that is before the start time', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '会議',
      allDay: false,
      date: null,
      startDateTime: '2026-12-01T15:00:00+09:00',
      endDateTime: '2026-12-01T14:00:00+09:00',
      location: null,
      description: null,
    });

    assert.strictEqual(result.endDateTime, new Date('2026-12-01T16:00:00+09:00').toISOString());
  });

  it('should throw on an invalid all-day date', () => {
    assert.throws(
      () =>
        normalizeExtractedEvent({
          hasEvent: true,
          title: '文化祭',
          allDay: true,
          date: '2026-13-40',
          startDateTime: null,
          endDateTime: null,
          location: null,
          description: null,
        }),
      /日付が不正/,
    );
  });

  it('should throw when the title is missing', () => {
    assert.throws(
      () =>
        normalizeExtractedEvent({
          hasEvent: true,
          title: '   ',
          allDay: true,
          date: '2026-12-01',
          startDateTime: null,
          endDateTime: null,
          location: null,
          description: null,
        }),
      /タイトル/,
    );
  });

  it('should pass through hasEvent=false', () => {
    assert.deepEqual(normalizeExtractedEvent({ hasEvent: false }), { hasEvent: false });
  });

  it('should extract and normalize via the injected Gemini function', async () => {
    let sentPrompt = '';
    const fakeExtract = async (_text, options) => {
      sentPrompt = options.prompt;
      return {
        hasEvent: true,
        title: 'テスト会議',
        allDay: false,
        date: null,
        startDateTime: '2026-12-02T10:00:00+09:00',
        endDateTime: '2026-12-02T11:00:00+09:00',
        location: '会議室',
        description: '架空のテスト予定です',
      };
    };

    const result = await extractEventFromText('明日10時からテスト会議', {
      referenceDate: new Date('2026-12-01T09:00:00+09:00'),
      extractFn: fakeExtract,
    });

    assert.strictEqual(result.title, 'テスト会議');
    assert.match(sentPrompt, /2026-12-01/);
  });

  it('should keep the stated date and time for the dance battle message', async () => {
    const fakeExtract = async () => ({
      hasEvent: true,
      title: 'ダンスバトル',
      allDay: false,
      date: null,
      startDateTime: '2026-11-28T12:00:00+09:00',
      endDateTime: '2026-11-28T13:00:00+09:00',
      location: '公民館',
      description: null,
    });

    const result = await extractEventFromText('11/28日　１２時~１３時　ダンスバトル　場所：公民館', {
      referenceDate: new Date('2026-11-27T12:16:00+09:00'),
      extractFn: fakeExtract,
    });

    assert.strictEqual(result.title, 'ダンスバトル');
    assert.strictEqual(result.startDateTime, new Date('2026-11-28T12:00:00+09:00').toISOString());
    assert.strictEqual(result.endDateTime, new Date('2026-11-28T13:00:00+09:00').toISOString());
    assert.strictEqual(result.location, '公民館');
  });

  it('should keep location and description from the extraction result', async () => {
    const fakeExtract = async () => ({
      hasEvent: true,
      title: '避難訓練',
      allDay: false,
      date: null,
      startDateTime: '2026-12-03T10:00:00+09:00',
      endDateTime: '2026-12-03T11:00:00+09:00',
      location: '体育館',
      description: '持ち物：上履き・水筒。雨天時は体育館に変更。',
    });

    const result = await extractEventFromText(
      '12/3 10時〜11時 体育館で避難訓練 持ち物：上履き・水筒 雨天時は体育館に変更',
      {
        referenceDate: new Date('2026-11-27T10:00:00+09:00'),
        extractFn: fakeExtract,
      },
    );

    assert.strictEqual(result.location, '体育館');
    assert.strictEqual(result.description, '持ち物：上履き・水筒。雨天時は体育館に変更。');
  });

  it('should include the location in the event summary when present', () => {
    const summary = formatEventSummary({
      title: 'ダンスバトル',
      allDay: false,
      startDateTime: '2026-11-28T12:00:00+09:00',
      location: '公民館',
    });

    assert.strictEqual(summary, '📅 ダンスバトル（2026-11-28 12:00〜） 場所：公民館');
  });

  it('should reject an extraction whose date differs from the single explicit date in the message', async () => {
    const fakeExtract = async () => ({
      hasEvent: true,
      title: 'ダンスバトル',
      allDay: false,
      date: null,
      startDateTime: '2026-11-27T12:30:00+09:00',
      endDateTime: '2026-11-27T13:30:00+09:00',
      location: '公民館',
      description: null,
    });

    await assert.rejects(
      extractEventFromText('11/28日　１２時~１３時　ダンスバトル　場所：公民館', {
        referenceDate: new Date('2026-11-27T12:16:00+09:00'),
        extractFn: fakeExtract,
      }),
      /日付.*一致しません/,
    );
  });

  it('should reject a wrong all-day date when the message states a single explicit date', async () => {
    const fakeExtract = async () => ({
      hasEvent: true,
      title: '忘年会',
      allDay: true,
      date: '2026-12-06',
      startDateTime: null,
      endDateTime: null,
      location: null,
      description: null,
    });

    await assert.rejects(
      extractEventFromText('12/5 忘年会', {
        referenceDate: new Date('2026-11-27T10:00:00+09:00'),
        extractFn: fakeExtract,
      }),
      /日付.*一致しません/,
    );
  });

  it('should retry once with the explicit date when the first extraction has the wrong date', async () => {
    const sentPrompts = [];
    const fakeExtract = async (_text, options) => {
      sentPrompts.push(options.prompt);
      // 1回目は日付を間違え、2回目（修正指示付き）は正しい日付を返す
      if (sentPrompts.length === 1) {
        return {
          hasEvent: true,
          title: 'ダンスバトル',
          allDay: false,
          date: null,
          startDateTime: '2026-12-01T12:00:00+09:00',
          endDateTime: '2026-12-01T13:00:00+09:00',
          location: '公民館',
          description: null,
        };
      }
      return {
        hasEvent: true,
        title: 'ダンスバトル',
        allDay: false,
        date: null,
        startDateTime: '2026-11-28T12:00:00+09:00',
        endDateTime: '2026-11-28T13:00:00+09:00',
        location: '公民館',
        description: null,
      };
    };

    const result = await extractEventFromText('11/28日　１２時~１３時　ダンスバトル　場所：公民館', {
      referenceDate: new Date('2026-11-27T12:16:00+09:00'),
      extractFn: fakeExtract,
    });

    assert.strictEqual(sentPrompts.length, 2);
    assert.match(sentPrompts[1], /修正指示/);
    assert.match(sentPrompts[1], /11\/28/);
    assert.strictEqual(result.startDateTime, new Date('2026-11-28T12:00:00+09:00').toISOString());
    assert.strictEqual(result.endDateTime, new Date('2026-11-28T13:00:00+09:00').toISOString());
  });
  it('should not apply the date guard when the message states multiple explicit dates', async () => {
    const fakeExtract = async () => ({
      hasEvent: true,
      title: '打ち合わせ',
      allDay: false,
      date: null,
      startDateTime: '2026-12-01T10:00:00+09:00',
      endDateTime: '2026-12-01T11:00:00+09:00',
      location: null,
      description: null,
    });

    const result = await extractEventFromText('11/28の件で12/1 10時に打ち合わせ', {
      referenceDate: new Date('2026-11-27T10:00:00+09:00'),
      extractFn: fakeExtract,
    });

    assert.strictEqual(result.startDateTime, new Date('2026-12-01T10:00:00+09:00').toISOString());
  });

  it('should skip the date guard in mock mode (fixed dummy date 2026-12-01)', async () => {
    let callCount = 0;
    const fakeExtract = async () => {
      callCount += 1;
      return {
        hasEvent: true,
        title: '【モック】テスト予定',
        allDay: true,
        date: '2026-12-01',
        startDateTime: null,
        endDateTime: null,
        location: null,
        description: 'MOCK_GEMINI=true による固定ダミー応答です',
      };
    };

    const result = await extractEventFromText('11/28日　１２時~１３時　ダンスバトル　場所：公民館', {
      referenceDate: new Date('2026-11-27T10:00:00+09:00'),
      env: { MOCK_GEMINI: 'true' },
      extractFn: fakeExtract,
    });

    assert.strictEqual(callCount, 1);
    assert.strictEqual(result.date, '2026-12-01');
  });

  it('should read text from blocks when text is empty', () => {
    const text = extractMessageText({
      text: '',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '12月1日は文化祭です' } }],
    });

    assert.strictEqual(text, '12月1日は文化祭です');
  });

  it('should format an all-day event summary', () => {
    const summary = formatEventSummary({ title: '文化祭', allDay: true, date: '2026-12-01' });

    assert.strictEqual(summary, '📅 文化祭（2026-12-01 終日）');
  });

  it('should reject with a timeout error when extraction hangs, within the shared budget', async () => {
    // signal を無視して永遠に返さない抽出関数でも、抽出全体の予算で打ち切れること
    const hangingExtract = () => new Promise(() => {});

    const startedAt = Date.now();
    await assert.rejects(
      () =>
        extractEventFromText('11/28日 12時〜13時 ダンスバトル 場所：公民館', {
          referenceDate: new Date('2026-11-27T12:16:00+09:00'),
          extractFn: hangingExtract,
          timeoutMs: 50,
        }),
      /タイムアウトしました（0秒）/,
    );
    assert(Date.now() - startedAt < 2000);
  });

  it('should normalize multi-day all-day events and fall back to single day when endDate <= date', () => {
    const multiDay = normalizeExtractedEvent({
      hasEvent: true,
      title: '冬休み合宿',
      allDay: true,
      date: '2026-12-20',
      endDate: '2026-12-25',
    });
    assert.strictEqual(multiDay.allDay, true);
    assert.strictEqual(multiDay.date, '2026-12-20');
    assert.strictEqual(multiDay.endDate, '2026-12-25');

    // 同日または逆転した終了日は安全に単日（endDate: null）へ正規化する
    const sameDay = normalizeExtractedEvent({
      hasEvent: true,
      title: 'テスト行事',
      allDay: true,
      date: '2026-12-20',
      endDate: '2026-12-20',
    });
    assert.strictEqual(sameDay.endDate, null);

    const reversed = normalizeExtractedEvent({
      hasEvent: true,
      title: 'テスト行事',
      allDay: true,
      date: '2026-12-25',
      endDate: '2026-12-20',
    });
    assert.strictEqual(reversed.endDate, null);

    assert.throws(
      () =>
        normalizeExtractedEvent({
          hasEvent: true,
          title: '不正終了日',
          allDay: true,
          date: '2026-12-20',
          endDate: '2026-02-30',
        }),
      /終了日が不正/,
    );
  });

  it('should format multi-day all-day and overnight timed event summaries', () => {
    const allDayRange = formatEventSummary({
      title: '冬休み合宿',
      allDay: true,
      date: '2026-12-20',
      endDate: '2026-12-25',
    });
    assert.strictEqual(allDayRange, '📅 冬休み合宿（2026-12-20〜2026-12-25 終日）');

    const overnightTimed = formatEventSummary({
      title: '宿泊研修',
      allDay: false,
      startDateTime: '2026-12-20T18:00:00+09:00',
      endDateTime: '2026-12-22T12:00:00+09:00',
    });
    assert.strictEqual(overnightTimed, '📅 宿泊研修（2026-12-20 18:00〜2026-12-22 12:00）');
  });

  it('should treat allDay=true as all-day even when AI also returns a 00:00 startDateTime', () => {
    const result = normalizeExtractedEvent({
      hasEvent: true,
      title: '忘年会',
      allDay: true,
      date: null,
      startDateTime: '2026-12-30T00:00:00+09:00',
      endDateTime: '2026-12-30T01:00:00+09:00',
    });

    assert.strictEqual(result.allDay, true);
    assert.strictEqual(result.date, '2026-12-30');
    assert.strictEqual(result.startDateTime, null);
    assert.strictEqual(result.endDateTime, null);
  });

  it('should coerce fabricated 00:00-01:00 event to all-day when message has no time expression', async () => {
    const result = await extractEventFromText('12月30日 忘年会', {
      referenceDate: new Date('2026-12-09T13:00:00+09:00'),
      env: { MOCK_GEMINI: 'false' },
      extractFn: async () => ({
        hasEvent: true,
        title: '忘年会',
        allDay: false,
        date: null,
        endDate: null,
        startDateTime: '2026-12-30T00:00:00+09:00',
        endDateTime: '2026-12-30T01:00:00+09:00',
      }),
    });

    assert.strictEqual(result.allDay, true);
    assert.strictEqual(result.date, '2026-12-30');
    assert.strictEqual(result.endDate, null);
    assert.strictEqual(result.startDateTime, null);
    assert.strictEqual(result.endDateTime, null);
  });

  it('should keep 00:00 timed event when message explicitly mentions midnight time', async () => {
    const result = await extractEventFromText('12月30日 0時〜1時 メンテナンス', {
      referenceDate: new Date('2026-12-09T13:00:00+09:00'),
      env: { MOCK_GEMINI: 'false' },
      extractFn: async () => ({
        hasEvent: true,
        title: 'メンテナンス',
        allDay: false,
        date: null,
        endDate: null,
        startDateTime: '2026-12-30T00:00:00+09:00',
        endDateTime: '2026-12-30T01:00:00+09:00',
      }),
    });

    assert.strictEqual(result.allDay, false);
    assert.strictEqual(result.date, null);
    assert.strictEqual(result.startDateTime, '2026-12-29T15:00:00.000Z');
  });

  it('should extract multiple events from a multi-line message and coerce timeless lines to all-day', async () => {
    const message = [
      '来週の時間割です。',
      '11/09（月）12:10〜より地殻変動対応訓練を実施予定',
      '11/11（水）担任は病院休暇で不在',
    ].join('\n');

    const result = await extractEventsFromText(message, {
      referenceDate: new Date('2026-11-05T10:00:00+09:00'),
      env: { MOCK_GEMINI: 'false' },
      extractFn: async () => ({
        hasEvent: true,
        events: [
          {
            title: '地殻変動対応訓練',
            allDay: false,
            date: null,
            endDate: null,
            startDateTime: '2026-11-09T12:10:00+09:00',
            endDateTime: '2026-11-09T13:10:00+09:00',
          },
          {
            title: '担任は病院休暇で不在',
            allDay: false,
            date: null,
            endDate: null,
            startDateTime: '2026-11-11T00:00:00+09:00',
            endDateTime: '2026-11-11T01:00:00+09:00',
          },
        ],
      }),
    });

    assert.strictEqual(result.hasEvent, true);
    assert.strictEqual(result.events.length, 2);
    assert.strictEqual(result.events[0].title, '地殻変動対応訓練');
    assert.strictEqual(result.events[0].allDay, false);
    assert.strictEqual(result.events[1].title, '担任は病院休暇で不在');
    assert.strictEqual(result.events[1].allDay, true);
    assert.strictEqual(result.events[1].date, '2026-11-11');
  });
});
