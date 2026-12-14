import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('the booking submit is the only button and the redundant booking links are absent', () => {
  assert.match(html, /<body>/);
  const buttons = html.match(/<button\b[^>]*>/gi) ?? [];
  assert.equal(buttons.length, 1);
  assert.match(buttons[0], /\btype="submit"/);
  assert.match(buttons[0], /\bdata-testid="booking-submit"/);
  assert.match(html, /<button\b[^>]*>この内容で予約する<\/button>/);
  assert.doesNotMatch(html, /日程を選んで予約する|履歴を更新|\broom-link\b|\bdata-room=/);
});

test('all three room types remain available in the booking form', () => {
  const form = html.match(/<form\b[^>]*\bid="booking-form"[^>]*>([\s\S]*?)<\/form>/)?.[1] ?? '';
  const roomSelect = form.match(/<select\b[^>]*\bname="room_type"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? '';
  const roomTypes = Array.from(roomSelect.matchAll(/<option\b[^>]*\bvalue="([^"]+)"/g), option => option[1]);
  assert.deepEqual(roomTypes, ['standard', 'deluxe', 'suite']);
});
